import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import pg from 'pg';
import { loadAdminConfig } from '../config';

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
