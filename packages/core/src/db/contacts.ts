import {
  decodeCursor,
  encodeCursor,
  prefixUpperBound,
  MAX_NAME_MATCHES,
  type Contact,
  type ContactPage,
  type ContactQuery,
  type ContactSource,
  type UsRegion,
} from '../contacts';
import type { TenantClient } from './pools';

/**
 * The contacts repository. Reads are plain SELECTs that filter by agency and `deleted_at is null`
 * explicitly (row-level security is the backstop); writes call the app_contact_* functions, which take the
 * agency and the actor from the tenant context and re-check the role.
 *
 * Every search is a keyset query on an index that matches its order, so a page costs the same at row
 * 200,000 as at row 1 (see tenancy-contacts-scale.integration.test.ts). Prefix searches are bytewise ranges,
 * not LIKE: only leakproof operators may drive an index under row-level security (migration 0013).
 */

interface ContactDbRow {
  id: string;
  phone_e164: string;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  company: string | null;
  region: UsRegion | null;
  source: ContactSource;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  /** created_at with microseconds, for the cursor: a JavaScript Date keeps only milliseconds. */
  created_key: string;
  /** Similarity to the search text, rounded to four decimals (name search only). */
  sim?: string;
}

const COLUMNS = `c.id, c.phone_e164, c.first_name, c.last_name, c.email, c.company, c.region, c.source,
  c.created_by, c.created_at, c.updated_at,
  to_char(c.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_key`;

const toContact = (r: ContactDbRow): Contact => ({
  id: r.id,
  phone: r.phone_e164,
  firstName: r.first_name,
  lastName: r.last_name,
  email: r.email,
  company: r.company,
  region: r.region,
  source: r.source,
  createdBy: r.created_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export interface ContactFields {
  phone: string;
  firstName?: string | null | undefined;
  lastName?: string | null | undefined;
  email?: string | null | undefined;
  company?: string | null | undefined;
  region?: string | null | undefined;
}

/** The keys app_contact_update understands, from the fields a caller names. */
function changesJson(changes: Partial<ContactFields>): string {
  const out: Record<string, string | null> = {};
  if (changes.phone !== undefined) out.phone = changes.phone;
  if (changes.firstName !== undefined) out.first_name = changes.firstName;
  if (changes.lastName !== undefined) out.last_name = changes.lastName;
  if (changes.email !== undefined) out.email = changes.email;
  if (changes.company !== undefined) out.company = changes.company;
  if (changes.region !== undefined) out.region = changes.region;
  return JSON.stringify(out);
}

export const contacts = {
  /** One live contact of the agency, or null (unknown, deleted, or another agency's). */
  async get(client: TenantClient, agencyId: string, contactId: string): Promise<Contact | null> {
    const { rows } = await client.query<ContactDbRow>(
      `select ${COLUMNS} from contacts c
        where c.agency_id = $1 and c.id = $2 and c.deleted_at is null`,
      [agencyId, contactId],
    );
    return rows[0] ? toContact(rows[0]) : null;
  },

  /**
   * One page, `limit` rows plus one to learn whether another follows. The SQL text is assembled only from
   * the fixed fragments below; every value is a parameter.
   */
  async search(
    client: TenantClient,
    agencyId: string,
    query: ContactQuery,
    cursor: string | undefined,
    limit: number,
  ): Promise<ContactPage> {
    const key = cursor === undefined ? undefined : decodeCursor(query, cursor);
    const values: unknown[] = [agencyId];
    const param = (value: unknown): string => {
      values.push(value);
      return `$${values.length}`;
    };
    const base = 'c.agency_id = $1 and c.deleted_at is null';
    let text: string;
    switch (query.kind) {
      case 'all': {
        const after =
          key?.kind === 'all'
            ? ` and (c.created_at, c.id) < (${param(key.createdAt)}::timestamptz, ${param(key.id)}::uuid)`
            : '';
        text = `select ${COLUMNS} from contacts c where ${base}${after}
                 order by c.created_at desc, c.id desc limit ${param(limit + 1)}`;
        break;
      }
      case 'phone': {
        const range = `c.phone_e164 ~>=~ ${param(query.prefix)}::text and c.phone_e164 ~<~ ${param(prefixUpperBound(query.prefix))}::text`;
        const after =
          key?.kind === 'phone' ? ` and c.phone_e164 ~>~ ${param(key.phone)}::text` : '';
        text = `select ${COLUMNS} from contacts c where ${base} and ${range}${after}
                 order by c.phone_e164 using ~<~ limit ${param(limit + 1)}`;
        break;
      }
      case 'email': {
        const range = `c.email >= ${param(query.prefix)}::text and c.email < ${param(prefixUpperBound(query.prefix))}::text`;
        const after =
          key?.kind === 'email'
            ? ` and (c.email, c.id) > (${param(key.email)}::text, ${param(key.id)}::uuid)`
            : '';
        text = `select ${COLUMNS} from contacts c where ${base} and ${range}${after}
                 order by c.email, c.id limit ${param(limit + 1)}`;
        break;
      }
      case 'name': {
        // Each term must start one of the three name parts. Bytewise range conditions on the lower-case
        // columns: leakproof, so they may drive the indexes under row-level security.
        const terms = query.terms
          .map((term) => {
            const lo = param(term);
            const hi = param(prefixUpperBound(term));
            return ` and ((c.first_lc >= ${lo}::text and c.first_lc < ${hi}::text)
                       or (c.last_lc >= ${lo}::text and c.last_lc < ${hi}::text)
                       or (c.company_lc >= ${lo}::text and c.company_lc < ${hi}::text))`;
          })
          .join('');
        const sim = `round(similarity(c.search_name, ${param(query.text)}::text)::numeric, 4)`;
        const after =
          key?.kind === 'name'
            ? ` where (x.sim < ${param(key.similarity)}::numeric
                       or (x.sim = ${param(key.similarity)}::numeric and x.id > ${param(key.id)}::uuid))`
            : '';
        text = `select * from (
                  select ${COLUMNS}, ${sim} as sim from contacts c where ${base}${terms}
                   limit ${param(MAX_NAME_MATCHES)}
                ) x${after} order by x.sim desc, x.id limit ${param(limit + 1)}`;
        break;
      }
    }
    const { rows } = await client.query<ContactDbRow>(text, values);
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    let nextCursor: string | null = null;
    if (hasMore && last !== undefined) {
      nextCursor = encodeCursor(
        query,
        query.kind === 'all'
          ? { kind: 'all', createdAt: last.created_key, id: last.id }
          : query.kind === 'phone'
            ? { kind: 'phone', phone: last.phone_e164 }
            : query.kind === 'email'
              ? { kind: 'email', email: last.email ?? '', id: last.id }
              : { kind: 'name', similarity: last.sim ?? '0', id: last.id },
      );
    }
    return { contacts: page.map(toContact), hasMore, nextCursor };
  },

  /** Create a contact (source `manual`); the phone must already be E.164. Returns its id. */
  async create(client: TenantClient, fields: ContactFields): Promise<string> {
    const { rows } = await client.query<{ id: string }>(
      'select app_contact_create($1, $2, $3, $4, $5, $6) as id',
      [
        fields.phone,
        fields.firstName ?? null,
        fields.lastName ?? null,
        fields.email ?? null,
        fields.company ?? null,
        fields.region ?? null,
      ],
    );
    const row = rows[0];
    if (!row) throw new Error('app_contact_create returned no row');
    return row.id;
  },

  /** Change the fields named in `changes` (null or blank clears one, except the phone). */
  async update(
    client: TenantClient,
    contactId: string,
    changes: Partial<ContactFields>,
  ): Promise<void> {
    await client.query('select app_contact_update($1, $2::jsonb)', [
      contactId,
      changesJson(changes),
    ]);
  },

  /** Soft-delete a live contact. */
  async remove(client: TenantClient, contactId: string): Promise<void> {
    await client.query('select app_contact_delete($1)', [contactId]);
  },
};
