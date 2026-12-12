import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import pg from 'pg';
import { loadAdminConfig } from '../config';
import { migrate } from '../migrate';
import { provisionLogins } from '../migrate/provision-logins';

export interface TestDatabase {
  name: string;
  /** Connection URL for the throwaway database, using the owner credentials. */
  url: string;
  drop(): Promise<void>;
}

/**
 * Create a uniquely named throwaway database for one integration test run.
 * Requires DATABASE_URL_ADMIN and fails loudly (ConfigError) when it is missing; never skips.
 */
export async function createTestDatabase(env = process.env): Promise<TestDatabase> {
  const { DATABASE_URL_ADMIN } = loadAdminConfig(env);
  const name = `tt_test_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: DATABASE_URL_ADMIN });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
  const url = new URL(DATABASE_URL_ADMIN);
  url.pathname = `/${name}`;
  return {
    name,
    url: url.toString(),
    async drop() {
      const client = new pg.Client({ connectionString: DATABASE_URL_ADMIN });
      await client.connect();
      try {
        await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      } finally {
        await client.end();
      }
    },
  };
}

/**
 * Drop databases and remove temp directories, continuing past individual failures. Throws one
 * AggregateError listing every failure after everything has been attempted.
 */
export async function cleanupTestResources(
  databases: readonly TestDatabase[],
  dirs: readonly string[],
): Promise<void> {
  const results = await Promise.allSettled([
    ...databases.map((db) => db.drop()),
    ...dirs.map((dir) => rm(dir, { recursive: true, force: true })),
  ]);
  const errors = results.flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []));
  if (errors.length > 0) {
    const detail = errors.map((e) => (e instanceof Error ? e.message : String(e))).join('; ');
    throw new AggregateError(
      errors,
      `Test cleanup failed for ${errors.length} resource(s): ${detail}`,
    );
  }
}

const TEST_DB_NAME_RE = /^tt_test_([0-9a-z]+)_[0-9a-f]{8}$/;

/**
 * Drop tt_test_* databases whose embedded creation time is older than `maxAgeMs` (default 1 hour),
 * left behind by crashed runs. Returns the names dropped.
 */
export async function sweepStaleTestDatabases(
  adminUrl: string,
  maxAgeMs = 3_600_000,
  now = Date.now(),
): Promise<string[]> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  const dropped: string[] = [];
  try {
    const { rows } = await client.query<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE datname LIKE 'tt\\_test\\_%'",
    );
    for (const { datname } of rows) {
      const match = TEST_DB_NAME_RE.exec(datname);
      if (!match) continue;
      const createdAt = parseInt(match[1] as string, 36);
      if (now - createdAt < maxAgeMs) continue;
      await client.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
      dropped.push(datname);
    }
  } finally {
    await client.end();
  }
  return dropped;
}

/** Local-test-only login credentials. Not secrets: they exist only on throwaway local clusters. */
export const TEST_APP_LOGIN = { name: 'tt_app_test_login', password: 'tt_app_test_login' };
export const TEST_SYSTEM_LOGIN = { name: 'tt_system_test_login', password: 'tt_system_test_login' };

export interface TenancyTestDatabase extends TestDatabase {
  /** Owner connection (the migration role). Setup only; assertions use appUrl/systemUrl. */
  ownerUrl: string;
  /** Connection as the tt_app login. */
  appUrl: string;
  /** Connection as the tt_system login. */
  systemUrl: string;
}

function withCredentials(url: string, login: { name: string; password: string }): string {
  const parsed = new URL(url);
  parsed.username = login.name;
  parsed.password = login.password;
  return parsed.toString();
}

/**
 * A throwaway database that is fully migrated, with the tt_app and tt_system test logins provisioned.
 * Needs DATABASE_URL_ADMIN (fails loudly without it).
 */
export async function createTenancyTestDatabase(env = process.env): Promise<TenancyTestDatabase> {
  const { DATABASE_URL_ADMIN } = loadAdminConfig(env);
  const db = await createTestDatabase(env);
  try {
    await migrate({ databaseUrl: db.url });
    await provisionLogins(DATABASE_URL_ADMIN, [
      { ...TEST_APP_LOGIN, group: 'tt_app' },
      { ...TEST_SYSTEM_LOGIN, group: 'tt_system' },
    ]);
  } catch (error) {
    await db.drop().catch(() => undefined);
    throw error;
  }
  return {
    ...db,
    ownerUrl: db.url,
    appUrl: withCredentials(db.url, TEST_APP_LOGIN),
    systemUrl: withCredentials(db.url, TEST_SYSTEM_LOGIN),
  };
}

export interface UnprotectedTable {
  table: string;
  problems: string[];
}

/**
 * Catalog check for tenant isolation: every table in schema public that has an agency_id column, plus
 * `agencies`, must have ENABLE and FORCE ROW LEVEL SECURITY and a policy for tt_app that has both
 * USING and WITH CHECK referring to app.agency_id. Returns the tables that fall short.
 */
export async function findUnprotectedTenantTables(client: pg.Client): Promise<UnprotectedTable[]> {
  const { rows } = await client.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
    has_policy: boolean;
  }>(`
    SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
      EXISTS (
        SELECT 1 FROM pg_policy p
        WHERE p.polrelid = c.oid
          AND p.polcmd = '*'
          AND p.polqual IS NOT NULL AND p.polwithcheck IS NOT NULL
          AND pg_get_expr(p.polqual, p.polrelid) LIKE '%app.agency_id%'
          AND pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%app.agency_id%'
          AND (p.polroles = '{0}'::oid[]
               OR (SELECT oid FROM pg_roles WHERE rolname = 'tt_app') = ANY (p.polroles))
      ) AS has_policy
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
      AND (c.relname = 'agencies'
           OR EXISTS (SELECT 1 FROM pg_attribute a
                      WHERE a.attrelid = c.oid AND a.attname = 'agency_id'
                        AND a.attnum > 0 AND NOT a.attisdropped))
    ORDER BY c.relname`);
  return rows.flatMap((r) => {
    const problems: string[] = [];
    if (!r.relrowsecurity) problems.push('row level security is not enabled');
    if (!r.relforcerowsecurity) problems.push('row level security is not forced');
    if (!r.has_policy)
      problems.push('no tt_app policy with both USING and WITH CHECK on app.agency_id');
    return problems.length > 0 ? [{ table: r.relname, problems }] : [];
  });
}
