import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTestDatabase,
  TEST_APP_LOGIN,
  TEST_SYSTEM_LOGIN,
  type TestDatabase,
} from '@texttorta/core/testing';
import { runMigrationTask } from '../docker/migrate-task';

const migrations = path.resolve(import.meta.dirname, '../../db/migrations');
let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.drop();
});

const as = (login: { name: string; password: string }): string => {
  const url = new URL(db.url);
  url.username = login.name;
  url.password = login.password;
  return url.toString();
};

describe('production migration task', () => {
  it('migrates, then creates logins whose passwords work, and can run again', async () => {
    const env = {
      TT_ENV: 'test',
      DATABASE_URL_OWNER: db.url,
      DATABASE_URL: as(TEST_APP_LOGIN),
      DATABASE_URL_SYSTEM: as(TEST_SYSTEM_LOGIN),
    };
    await runMigrationTask(env, migrations);
    await runMigrationTask(env, migrations);

    for (const [url, group] of [
      [env.DATABASE_URL, 'tt_app'],
      [env.DATABASE_URL_SYSTEM, 'tt_system'],
    ] as const) {
      // Signing in proves the server accepted the SCRAM verifier as this password.
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        const { rows } = await client.query<{ member: boolean }>(
          `SELECT pg_has_role(current_user, $1, 'USAGE') AS member`,
          [group],
        );
        expect(rows[0]?.member).toBe(true);
      } finally {
        await client.end();
      }
    }
  });

  it('DB_PASSWORD_ENCODING=plain (Neon) also gives logins whose passwords work; other values are refused', async () => {
    const env = {
      TT_ENV: 'test',
      DATABASE_URL_OWNER: db.url,
      DATABASE_URL: as(TEST_APP_LOGIN),
      DATABASE_URL_SYSTEM: as(TEST_SYSTEM_LOGIN),
      DB_PASSWORD_ENCODING: 'plain',
    };
    await runMigrationTask(env, migrations);
    const client = new pg.Client({ connectionString: env.DATABASE_URL });
    await client.connect();
    await client.end();
    await expect(
      runMigrationTask({ ...env, DB_PASSWORD_ENCODING: 'md5' }, migrations),
    ).rejects.toThrow(/DB_PASSWORD_ENCODING/);
  });
});
