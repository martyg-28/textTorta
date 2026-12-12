import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { loadOwnerConfig } from '../config';

export interface TestDatabase {
  name: string;
  /** Connection URL for the throwaway database, using the owner credentials. */
  url: string;
  drop(): Promise<void>;
}

/**
 * Create a uniquely named throwaway database for one integration test run.
 * Requires DATABASE_URL_OWNER and fails loudly (ConfigError) when it is missing; never skips.
 */
export async function createTestDatabase(env = process.env): Promise<TestDatabase> {
  const { DATABASE_URL_OWNER } = loadOwnerConfig(env);
  const name = `tt_test_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: DATABASE_URL_OWNER });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
  const url = new URL(DATABASE_URL_OWNER);
  url.pathname = `/${name}`;
  return {
    name,
    url: url.toString(),
    async drop() {
      const client = new pg.Client({ connectionString: DATABASE_URL_OWNER });
      await client.connect();
      try {
        await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      } finally {
        await client.end();
      }
    },
  };
}
