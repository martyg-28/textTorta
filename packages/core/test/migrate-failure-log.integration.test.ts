import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { logFailure } from '../src/logger';
import { ADVISORY_LOCK_KEY, migrate } from '../src/migrate';
import { provisionLogins } from '../src/migrate/provision-logins';
import { cleanupTestResources, createTestDatabase, type TestDatabase } from '../src/testing';

/** What the command-line entrypoints log for a failed migration: identifiers and codes, never text. */

const dbs: TestDatabase[] = [];
const dirs: string[] = [];

afterEach(() => vi.restoreAllMocks());
afterAll(() => cleanupTestResources(dbs, dirs));

async function setup(files: Record<string, string>): Promise<{ url: string; dir: string }> {
  const db = await createTestDatabase();
  dbs.push(db);
  const dir = await mkdtemp(path.join(tmpdir(), 'tt-migrations-'));
  dirs.push(dir);
  for (const [name, sql] of Object.entries(files)) await writeFile(path.join(dir, name), sql);
  return { url: db.url, dir };
}

/** The one line logFailure writes for the error `run` rejects with. */
async function logged(run: () => Promise<unknown>): Promise<Record<string, unknown>> {
  const error: unknown = await run().then(
    () => {
      throw new Error('expected a failure');
    },
    (e: unknown) => e,
  );
  const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  logFailure('migration failed', error);
  expect(spy).toHaveBeenCalledTimes(1);
  const text = spy.mock.calls[0]?.[0] as string;
  spy.mockRestore();
  expect(text).not.toContain('SECRET_TEXT');
  return JSON.parse(text) as Record<string, unknown>;
}

const FIRST = { '0001_a.sql': 'CREATE TABLE a (id integer);' };

describe('migration failure logging', () => {
  it('apply_failed: the file name and the SQLSTATE of the cause, not the message', async () => {
    const { url, dir } = await setup({
      ...FIRST,
      '0002_bad.sql': "SELECT 'SECRET_TEXT'::integer;",
    });
    expect(await logged(() => migrate({ databaseUrl: url, dir }))).toMatchObject({
      msg: 'migration failed',
      error_name: 'MigrationError',
      failure_reason: 'apply_failed',
      migration: '0002_bad.sql',
      sqlstate: '22P02',
    });
  });

  it('checksum_mismatch, renamed, missing and out_of_order name the file', async () => {
    const { url, dir } = await setup({ ...FIRST, '0003_c.sql': 'CREATE TABLE c (id integer);' });
    await migrate({ databaseUrl: url, dir });
    const run = () => migrate({ databaseUrl: url, dir });
    const file = (name: string): string => path.join(dir, name);
    const expectLine = async (failure_reason: string, migration: string): Promise<void> => {
      const line = await logged(run);
      expect(line).toMatchObject({ failure_reason, migration });
      expect(line).not.toHaveProperty('sqlstate');
    };

    await writeFile(file('0001_a.sql'), 'CREATE TABLE a (id bigint);');
    await expectLine('checksum_mismatch', '0001_a.sql');
    await writeFile(file('0001_a.sql'), FIRST['0001_a.sql']);

    await writeFile(file('0002_b.sql'), 'SELECT 1;');
    await expectLine('out_of_order', '0002_b.sql');
    await rm(file('0002_b.sql'));

    await rm(file('0003_c.sql'));
    await expectLine('missing', '0003_c.sql');
    await writeFile(file('0003_renamed.sql'), 'CREATE TABLE c (id integer);');
    await expectLine('renamed', '0003_renamed.sql');
  });

  it('lock_timeout: a table lock (with SQLSTATE 55P03) and the advisory lock', async () => {
    const { url, dir } = await setup(FIRST);
    await migrate({ databaseUrl: url, dir });
    await writeFile(path.join(dir, '0002_alter.sql'), 'ALTER TABLE a ADD COLUMN x integer;');
    const holder = new pg.Client({ connectionString: url });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE a IN ACCESS EXCLUSIVE MODE');
      expect(
        await logged(() => migrate({ databaseUrl: url, dir, lockTimeoutMs: 200 })),
      ).toMatchObject({
        failure_reason: 'lock_timeout',
        migration: '0002_alter.sql',
        sqlstate: '55P03',
      });
      await holder.query('ROLLBACK');
      await holder.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_KEY]);
      expect(
        await logged(() => migrate({ databaseUrl: url, dir, advisoryLockTimeoutMs: 200 })),
      ).toMatchObject({ failure_reason: 'lock_timeout' });
    } finally {
      await holder.end();
    }
  });

  it('invalid_filename and duplicate_version', async () => {
    const bad = await setup({ 'SECRET_TEXT.sql': 'SELECT 1;' });
    const line = await logged(() => migrate({ databaseUrl: bad.url, dir: bad.dir }));
    expect(line).toMatchObject({ failure_reason: 'invalid_filename' });
    expect(line).not.toHaveProperty('migration');
    const twice = await setup({ ...FIRST, '0001_b.sql': 'SELECT 1;' });
    expect(await logged(() => migrate({ databaseUrl: twice.url, dir: twice.dir }))).toMatchObject({
      failure_reason: 'duplicate_version',
      migration: '0001_b.sql',
    });
  });

  it('login provisioning logs its reason too', async () => {
    const spec = { name: 'postgres', password: 'x', group: 'tt_app' };
    expect(await logged(() => provisionLogins('postgres://u@127.0.0.1/x', [spec]))).toMatchObject({
      error_name: 'ProvisionError',
      failure_reason: 'reserved_name',
    });
  });
});
