import pg from 'pg';
import {
  DomainError,
  createDatabase,
  registerAgency,
  type Actor,
  type Database,
  type DomainErrorCode,
  type Role,
} from '../src';
import { createTenancyTestDatabase, type TenancyTestDatabase } from '../src/testing';

export async function newTenancyDb(
  dbs: TenancyTestDatabase[],
): Promise<{ t: TenancyTestDatabase; db: Database }> {
  const t = await createTenancyTestDatabase();
  dbs.push(t);
  const db = await createDatabase(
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
  return db.system.upsertUser(
    'https://issuer.test',
    `sub-${tag}`,
    `${tag}@Example.com`,
    emailVerified,
  );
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

/**
 * Run `fn` in a transaction on a fresh connection with the given tenant context (or none) and, when
 * `userId` is given, the acting user the way withTenant sets it.
 */
export async function inTx<T>(
  url: string,
  agencyId: string | null,
  fn: (c: pg.Client) => Promise<T>,
  userId: string | null = null,
): Promise<T> {
  return withClient(url, async (c) => {
    await c.query('begin');
    try {
      if (agencyId !== null)
        await c.query("select set_config('app.agency_id', $1, true)", [agencyId]);
      if (userId !== null) await c.query("select set_config('app.user_id', $1, true)", [userId]);
      return await fn(c);
    } finally {
      await c.query('rollback').catch(() => undefined);
    }
  });
}

/** `inTx` as an authenticated actor: the context withTenant sets for `userId` in `agencyId`. */
export const inTxAs = <T>(
  url: string,
  agencyId: string,
  userId: string,
  fn: (c: pg.Client) => Promise<T>,
): Promise<T> => inTx(url, agencyId, fn, userId);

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

/** The SQLSTATE and message of the database error `p` rejects with; fails if it resolves or throws otherwise. */
export async function pgError(p: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await p;
  } catch (e) {
    if (e instanceof pg.DatabaseError) return { code: e.code ?? '', message: e.message };
    throw e;
  }
  throw new Error('expected a database error, but the statement succeeded');
}

export interface Team {
  agencyId: string;
  owner: { userId: string; email: string };
  admin: { userId: string; email: string };
  agent: { userId: string; email: string };
}

/** An agency with one member per role (owner, admin, agent), created through the real paths. */
export async function makeTeam(db: Database, ownerUrl: string, label = 'team'): Promise<Team> {
  const { agencyId, owner } = await makeAgency(db, label);
  const admin = await makeUser(db, 'admin');
  const agent = await makeUser(db, 'agent');
  await addMember(ownerUrl, agencyId, admin.userId, 'admin');
  await addMember(ownerUrl, agencyId, agent.userId, 'agent');
  return { agencyId, owner, admin, agent };
}

/** 'ok' when `p` resolves, the DomainError code when it rejects with one, else 'other'. */
export async function code(p: Promise<unknown>): Promise<DomainErrorCode | 'ok' | 'other'> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof DomainError ? e.code : 'other';
  }
}
