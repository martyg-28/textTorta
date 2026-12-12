import pg from 'pg';
import { createDatabase, registerAgency, type Actor, type Database, type Role } from '../src';
import { createTenancyTestDatabase, type TenancyTestDatabase } from '../src/testing';

export async function newTenancyDb(
  dbs: TenancyTestDatabase[],
): Promise<{ t: TenancyTestDatabase; db: Database }> {
  const t = await createTenancyTestDatabase();
  dbs.push(t);
  const db = createDatabase(
    { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
    { max: 8 },
  );
  return { t, db };
}

let counter = 0;
export const unique = (prefix: string): string =>
  `${prefix}-${process.pid.toString(36)}-${(counter++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export async function makeUser(
  db: Database,
  label = 'user',
  emailVerified = true,
): Promise<{ userId: string; email: string }> {
  const tag = unique(label);
  return db.system.upsertUser(`sub-${tag}`, `${tag}@Example.com`, emailVerified);
}

export async function makeAgency(
  db: Database,
  label = 'agency',
): Promise<{ agencyId: string; owner: { userId: string; email: string } }> {
  const owner = await makeUser(db, `${label}-owner`);
  const agencyId = await registerAgency(db, {
    userId: owner.userId,
    name: `Agency ${label}`,
    slug: unique(label).toLowerCase(),
  });
  return { agencyId, owner };
}

/** Add a membership directly as the migration owner (test setup only; never used for assertions). */
export async function addMember(
  ownerUrl: string,
  agencyId: string,
  userId: string,
  role: Role,
  status: 'active' | 'removed' = 'active',
): Promise<void> {
  await withClient(ownerUrl, (c) =>
    c.query('insert into memberships (agency_id, user_id, role, status) values ($1, $2, $3, $4)', [
      agencyId,
      userId,
      role,
      status,
    ]),
  );
}

export async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  client.on('error', () => undefined);
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** Run `fn` in a transaction on a fresh connection with the given tenant context (or none). */
export async function inTx<T>(
  url: string,
  agencyId: string | null,
  fn: (c: pg.Client) => Promise<T>,
): Promise<T> {
  return withClient(url, async (c) => {
    await c.query('begin');
    try {
      if (agencyId !== null)
        await c.query("select set_config('app.agency_id', $1, true)", [agencyId]);
      return await fn(c);
    } finally {
      await c.query('rollback').catch(() => undefined);
    }
  });
}

/** Run a statement inside a savepoint so a failure does not abort the surrounding transaction. */
export async function tryQuery(
  c: pg.Client,
  text: string,
  values: unknown[] = [],
): Promise<
  { ok: true; rowCount: number; rows: unknown[] } | { ok: false; message: string; code: string }
> {
  await c.query('savepoint s');
  try {
    const r = await c.query(text, values);
    await c.query('release savepoint s');
    return { ok: true, rowCount: r.rowCount ?? 0, rows: r.rows };
  } catch (e) {
    await c.query('rollback to savepoint s');
    const err = e as { message?: string; code?: string };
    return { ok: false, message: err.message ?? '', code: err.code ?? '' };
  }
}

export const asActor = (userId: string, agencyId: string): Actor => ({ userId, agencyId });
