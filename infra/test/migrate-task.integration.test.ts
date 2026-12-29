import { randomBytes } from 'node:crypto';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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

  it('plain mode sends a password only to create a login or to rotate it', async () => {
    // Throwaway role names: the shared test logins must keep their passwords while other files run.
    const suffix = randomBytes(6).toString('hex');
    const names = [`tt_test_plain_app_${suffix}`, `tt_test_plain_system_${suffix}`] as const;
    const env = (password: string) => ({
      TT_ENV: 'test',
      DATABASE_URL_OWNER: db.url,
      DATABASE_URL: as({ name: names[0], password }),
      DATABASE_URL_SYSTEM: as({ name: names[1], password }),
      DB_PASSWORD_ENCODING: 'plain',
    });
    const connects = async (url: string): Promise<boolean> => {
      const client = new pg.Client({ connectionString: url });
      try {
        await client.connect();
        await client.end();
        return true;
      } catch {
        return false;
      }
    };
    const query = vi.spyOn(pg.Client.prototype, 'query');
    const sent = (verb: 'CREATE' | 'ALTER'): number =>
      query.mock.calls.filter(([text]) => String(text).startsWith(`${verb} ROLE `)).length;
    const first = randomBytes(18).toString('hex');
    const second = randomBytes(18).toString('hex');
    try {
      await runMigrationTask(env(first), migrations);
      expect([sent('CREATE'), sent('ALTER')]).toEqual([2, 0]);

      query.mockClear();
      await runMigrationTask(env(first), migrations);
      expect([sent('CREATE'), sent('ALTER')]).toEqual([0, 0]);

      query.mockClear();
      await runMigrationTask(env(second), migrations);
      expect([sent('CREATE'), sent('ALTER')]).toEqual([0, 2]);
      expect(await connects(env(second).DATABASE_URL)).toBe(true);
      expect(await connects(env(first).DATABASE_URL)).toBe(false);
    } finally {
      query.mockRestore();
      const owner = new pg.Client({ connectionString: db.url });
      await owner.connect();
      try {
        for (const name of names) await owner.query(`DROP ROLE IF EXISTS ${name}`);
      } finally {
        await owner.end();
      }
    }
  });
});
