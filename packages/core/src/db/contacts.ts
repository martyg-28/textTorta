import {
  decodeCursor,
  decodeListCursor,
  encodeCursor,
  encodeListCursor,
  type Contact,
  type ContactPage,
  type ContactSource,
  type UsRegion,
} from '../contacts';
import type { TenantClient } from './pools';

/**
 * The contacts repository. Reads are plain SELECTs that filter by agency and `deleted_at is null`
 * explicitly (row-level security is the backstop); writes call the app_contact_* functions, which take the
 * agency and the actor from the tenant context and re-check the role.
 *
 * The listing is a keyset query on an index that matches its order. A search is app_contact_search, a
 * SECURITY DEFINER function (migrations 0021 to 0023): the application role cannot use the search indexes
 * itself (their operators are not leakproof under row-level security), so the function does it, for the
 * caller's agency only.
 * See tenancy-contacts-scale.integration.test.ts for what a page costs at 200,000 rows.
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
}

/** A contact inside the `items` JSON of app_contact_search: timestamps are text (UTC, microseconds). */
type SearchItemRow = Omit<ContactDbRow, 'created_at' | 'updated_at' | 'created_key'> & {
  created_at: string;
  updated_at: string;
};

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
   * One page of the plain listing, newest first: `limit` rows plus one to learn whether another follows.
   * Keyset on (created_at, id) with a matching index; explicit agency and deleted_at filters.
   */
  async list(
    client: TenantClient,
    agencyId: string,
    cursor: string | undefined,
    limit: number,
  ): Promise<ContactPage> {
    const key = cursor === undefined ? undefined : decodeListCursor(cursor);
    const { rows } = await client.query<ContactDbRow>(
      `select ${COLUMNS} from contacts c
        where c.agency_id = $1 and c.deleted_at is null
          and ($2::timestamptz is null or (c.created_at, c.id) < ($2::timestamptz, $3::uuid))
        order by c.created_at desc, c.id desc limit $4`,
      [agencyId, key?.createdAt ?? null, key?.id ?? null, limit + 1],
    );
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const nextCursor =
      hasMore && last !== undefined ? encodeListCursor(last.created_key, last.id) : null;
    return { items: page.map(toContact), nextCursor, partial: false };
  },

  /**
   * One page of a search, through app_contact_search (which derives the agency from the session and does
   * the matching and ordering; docs/ARCHITECTURE.md section 6). `q` is passed as it was typed.
   */
  async search(
    client: TenantClient,
    q: string,
    cursor: string | undefined,
    limit: number,
  ): Promise<ContactPage> {
    const after = cursor === undefined ? null : JSON.stringify(decodeCursor(q, cursor));
    // The function answers with ONE row: the page, the cursor of the next one and the flag, each a column
    // of its own, so nothing about the whole result is read off a contact.
    const { rows } = await client.query<{
      items: SearchItemRow[];
      next_cursor: unknown;
      partial: boolean;
    }>('select items, next_cursor, partial from app_contact_search($1, $2::jsonb, $3)', [
      q,
      after,
      limit,
    ]);
    const result = rows[0];
    if (result === undefined) throw new Error('app_contact_search returned no row');
    return {
      items: result.items.map((r) =>
        toContact({
          ...r,
          created_at: new Date(r.created_at),
          updated_at: new Date(r.updated_at),
          created_key: r.created_at,
        }),
      ),
      nextCursor: result.next_cursor === null ? null : encodeCursor(q, result.next_cursor),
      partial: result.partial,
    };
  },

  /** Create a contact; `source` is chosen by the calling service, never by a request. The phone must already be E.164. Returns its id. */
  async create(
    client: TenantClient,
    fields: ContactFields,
    source: ContactSource,
  ): Promise<string> {
    const { rows } = await client.query<{ id: string }>(
      'select app_contact_create($1, $2, $3, $4, $5, $6, $7) as id',
      [
        fields.phone,
        fields.firstName ?? null,
        fields.lastName ?? null,
        fields.email ?? null,
        fields.company ?? null,
        fields.region ?? null,
        source,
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
