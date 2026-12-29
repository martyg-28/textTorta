import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { loadAdminConfig } from '../src/config';
import { ADVISORY_LOCK_KEY, migrate, MigrationError } from '../src/migrate';
import { createDatabaseIfMissing } from '../src/migrate/create-db';
import {
  cleanupTestResources,
  createTestDatabase,
  sweepStaleTestDatabases,
  type TestDatabase,
} from '../src/testing';

async function query<T extends pg.QueryResultRow>(url: string, sql: string): Promise<T[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<T>(sql)).rows;
  } finally {
    await client.end();
  }
}

async function writeMigrations(dir: string, files: Record<string, string>): Promise<void> {
  for (const [name, sql] of Object.entries(files)) await writeFile(path.join(dir, name), sql);
}

const REAL_MIGRATIONS = [
  '0001_baseline.sql',
  '0002_roles.sql',
  '0003_tenancy_tables.sql',
  '0004_system_functions.sql',
  '0005_app_functions.sql',
  '0006_agency_name_visible.sql',
  '0007_system_get_user.sql',
  '0008_quotas.sql',
  '0009_keep_verified_email.sql',
  '0010_session_revocation.sql',
  '0011_agency_name_bidi.sql',
  '0012_quota_error_codes.sql',
  '0013_revoke_sessions_not_before.sql',
  '0014_create_agency_dedupe.sql',
  '0015_revoke_sessions_db_clock.sql',
  '0016_revoke_sessions_bounded_issue_time.sql',
  '0017_contacts.sql',
  '0018_contact_functions.sql',
  '0019_contact_search.sql',
  '0020_contact_search_bounded.sql',
  '0021_contact_search_keys.sql',
  '0022_contact_search_indexes.sql',
  '0023_contact_search_tiered.sql',
  '0030_messaging_tables.sql',
  '0031_messaging_functions.sql',
  '0032_messaging_system_functions.sql',
  '0033_messaging_audit_actions.sql',
  '0034_users_auth_issuer.sql',
];

const FIXTURE = {
  '0001_create_a.sql': 'CREATE TABLE a (id integer PRIMARY KEY);',
  '0002_create_b.sql': 'CREATE TABLE b (id integer PRIMARY KEY);',
  '0003_seed_a.sql': 'INSERT INTO a (id) VALUES (1);',
};

describe('migration runner (real PostgreSQL)', () => {
  const dbs: TestDatabase[] = [];
  const dirs: string[] = [];

  async function freshDb(): Promise<TestDatabase> {
    const db = await createTestDatabase();
    dbs.push(db);
    return db;
  }

  async function fixtureDir(files: Record<string, string> = FIXTURE): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'tt-migrations-'));
    dirs.push(dir);
    await writeMigrations(dir, files);
    return dir;
  }

  afterAll(async () => {
    await cleanupTestResources(dbs, dirs);
  });

  it('fails loudly instead of skipping when DATABASE_URL_ADMIN is not set', async () => {
    await expect(createTestDatabase({})).rejects.toThrow(/DATABASE_URL_ADMIN: missing/);
  });

  it('migrates a fresh database from zero with the real baseline and installs the extensions', async () => {
    const db = await freshDb();
    const result = await migrate({ databaseUrl: db.url });
    expect(result.applied).toEqual(REAL_MIGRATIONS);
    const ext = await query<{ extname: string }>(
      db.url,
      "SELECT extname FROM pg_extension WHERE extname IN ('pgcrypto','pg_trgm') ORDER BY extname",
    );
    expect(ext.map((r) => r.extname)).toEqual(['pg_trgm', 'pgcrypto']);
    const rows = await query<{ version: number; name: string; checksum: string }>(
      db.url,
      'SELECT version, name, checksum FROM schema_migrations',
    );
    expect(rows).toHaveLength(REAL_MIGRATIONS.length);
    expect(rows[0]).toMatchObject({ version: 1, name: 'baseline' });
    expect(rows[0]?.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it('applies fixture migrations in numeric order from zero', async () => {
    const db = await freshDb();
    const dir = await fixtureDir();
    const result = await migrate({ databaseUrl: db.url, dir });
    expect(result.applied).toEqual(Object.keys(FIXTURE));
    const rows = await query<{ id: number }>(db.url, 'SELECT id FROM a');
    expect(rows).toEqual([{ id: 1 }]);
  });

  it('re-running is a no-op', async () => {
    const db = await freshDb();
    const dir = await fixtureDir();
    await migrate({ databaseUrl: db.url, dir });
    const second = await migrate({ databaseUrl: db.url, dir });
    expect(second.applied).toEqual([]);
    const rows = await query<{ n: string }>(db.url, 'SELECT count(*) AS n FROM schema_migrations');
    expect(rows[0]?.n).toBe('3');
  });

  it('aborts when the checksum of an applied migration has changed', async () => {
    const db = await freshDb();
    const dir = await fixtureDir();
    await migrate({ databaseUrl: db.url, dir });
    await writeFile(
      path.join(dir, '0002_create_b.sql'),
      'CREATE TABLE b (id integer PRIMARY KEY, x text);',
    );
    await writeFile(path.join(dir, '0004_new.sql'), 'CREATE TABLE c (id integer);');
    await expect(migrate({ databaseUrl: db.url, dir })).rejects.toThrow(
      /Checksum mismatch.*0002_create_b\.sql/,
    );
    // Nothing from the run was applied: the new migration must not have run.
    const tables = await query<{ tablename: string }>(
      db.url,
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'c'",
    );
    expect(tables).toEqual([]);
  });

  it('aborts when an applied migration file is missing', async () => {
    const db = await freshDb();
    const dir = await fixtureDir();
    await migrate({ databaseUrl: db.url, dir });
    await rm(path.join(dir, '0003_seed_a.sql'));
    await expect(migrate({ databaseUrl: db.url, dir })).rejects.toBeInstanceOf(MigrationError);
  });

  it('rolls back a failing migration and records nothing for it', async () => {
    const db = await freshDb();
    const dir = await fixtureDir({
      '0001_ok.sql': 'CREATE TABLE ok (id integer);',
      '0002_bad.sql': 'CREATE TABLE half (id integer); SELECT 1/0;',
    });
    await expect(migrate({ databaseUrl: db.url, dir })).rejects.toThrow(/0002_bad\.sql failed/);
    const versions = await query<{ version: number }>(
      db.url,
      'SELECT version FROM schema_migrations',
    );
    expect(versions).toEqual([{ version: 1 }]);
    const half = await query(db.url, "SELECT 1 FROM pg_tables WHERE tablename = 'half'");
    expect(half).toEqual([]);
  });

  it('two concurrent runs do not double-apply', async () => {
    const db = await freshDb();
    const dir = await fixtureDir({
      ...FIXTURE,
      // Slow migration widens the race window so a missing lock would show up.
      '0004_slow.sql': 'SELECT pg_sleep(1); CREATE TABLE slow (id integer);',
    });
    const results = await Promise.all([
      migrate({ databaseUrl: db.url, dir }),
      migrate({ databaseUrl: db.url, dir }),
      migrate({ databaseUrl: db.url, dir }),
    ]);
    const allApplied = results.flatMap((r) => r.applied);
    expect(allApplied.sort()).toEqual([
      '0001_create_a.sql',
      '0002_create_b.sql',
      '0003_seed_a.sql',
      '0004_slow.sql',
    ]);
    const rows = await query<{ n: string }>(db.url, 'SELECT count(*) AS n FROM schema_migrations');
    expect(rows[0]?.n).toBe('4');
    const seeded = await query<{ n: string }>(db.url, 'SELECT count(*) AS n FROM a');
    expect(seeded[0]?.n).toBe('1');
  });
});

describe('db:create helper (real PostgreSQL)', () => {
  it('creates the database named in DATABASE_URL_OWNER once, then leaves it alone', async () => {
    const admin = loadAdminConfig();
    const throwaway = await createTestDatabase();
    // Reuse the throwaway name as an unused target: drop it, then let createDatabaseIfMissing recreate it.
    await throwaway.drop();
    try {
      const first = await createDatabaseIfMissing(admin.DATABASE_URL_ADMIN, throwaway.url);
      expect(first).toEqual({ name: throwaway.name, created: true });
      const second = await createDatabaseIfMissing(admin.DATABASE_URL_ADMIN, throwaway.url);
      expect(second).toEqual({ name: throwaway.name, created: false });
      const result = await migrate({ databaseUrl: throwaway.url });
      expect(result.applied).toEqual(REAL_MIGRATIONS);
    } finally {
      await throwaway.drop();
    }
  });
});

describe('migration runner safeguards (real PostgreSQL)', () => {
  const dbs: TestDatabase[] = [];
  const dirs: string[] = [];

  async function freshDb(): Promise<TestDatabase> {
    const db = await createTestDatabase();
    dbs.push(db);
    return db;
  }

  async function fixtureDir(files: Record<string, string>): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'tt-migrations-'));
    dirs.push(dir);
    await writeMigrations(dir, files);
    return dir;
  }

  afterAll(async () => {
    await cleanupTestResources(dbs, dirs);
  });

  it('rejects a pending migration numbered below the highest applied version', async () => {
    const db = await freshDb();
    const dir = await fixtureDir({
      '0001_a.sql': 'CREATE TABLE a (id integer);',
      '0003_c.sql': 'CREATE TABLE c (id integer);',
    });
    await migrate({ databaseUrl: db.url, dir });
    await writeFile(path.join(dir, '0002_b.sql'), 'CREATE TABLE b (id integer);');
    await expect(migrate({ databaseUrl: db.url, dir })).rejects.toThrow(
      /0002_b\.sql.*below the highest applied version 3/,
    );
    const b = await query(db.url, "SELECT 1 FROM pg_tables WHERE tablename = 'b'");
    expect(b).toEqual([]);
  });

  it('aborts when an applied migration was renamed but kept its content', async () => {
    const db = await freshDb();
    const dir = await fixtureDir({ '0001_old_name.sql': 'CREATE TABLE a (id integer);' });
    await migrate({ databaseUrl: db.url, dir });
    await rm(path.join(dir, '0001_old_name.sql'));
    await writeFile(path.join(dir, '0001_new_name.sql'), 'CREATE TABLE a (id integer);');
    await expect(migrate({ databaseUrl: db.url, dir })).rejects.toThrow(
      /name mismatch.*old_name.*new_name/is,
    );
  });

  it('reports the original error when the connection dies and ROLLBACK also fails', async () => {
    const db = await freshDb();
    const dir = await fixtureDir({
      '0001_kill.sql': 'SELECT pg_terminate_backend(pg_backend_pid());',
    });
    await expect(migrate({ databaseUrl: db.url, dir })).rejects.toThrow(
      /0001_kill\.sql failed.*terminat/is,
    );
  });

  it('applies lock_timeout inside each migration transaction', async () => {
    const db = await freshDb();
    const dir = await fixtureDir({ '0001_a.sql': 'CREATE TABLE a (id integer);' });
    await migrate({ databaseUrl: db.url, dir });
    await writeFile(path.join(dir, '0002_alter.sql'), 'ALTER TABLE a ADD COLUMN x integer;');
    const holder = new pg.Client({ connectionString: db.url });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE a IN ACCESS EXCLUSIVE MODE');
      const started = Date.now();
      await expect(migrate({ databaseUrl: db.url, dir, lockTimeoutMs: 300 })).rejects.toThrow(
        /0002_alter\.sql failed.*lock timeout/is,
      );
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await holder.query('ROLLBACK');
      await holder.end();
    }
  });

  it('gives up with a clear error when the advisory lock cannot be acquired in time', async () => {
    const db = await freshDb();
    const dir = await fixtureDir({ '0001_a.sql': 'CREATE TABLE a (id integer);' });
    const holder = new pg.Client({ connectionString: db.url });
    await holder.connect();
    try {
      await holder.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_KEY]);
      await expect(
        migrate({ databaseUrl: db.url, dir, advisoryLockTimeoutMs: 400 }),
      ).rejects.toThrow(/advisory lock/);
    } finally {
      await holder.end();
    }
  });

  it('runs a file marked "-- migrate:no-transaction" outside a transaction', async () => {
    const db = await freshDb();
    const dir = await fixtureDir({
      '0001_a.sql': 'CREATE TABLE a (id integer);',
      '0002_index.sql':
        '-- migrate:no-transaction\nCREATE INDEX CONCURRENTLY a_id_idx ON a (id);\n',
    });
    const result = await migrate({ databaseUrl: db.url, dir });
    expect(result.applied).toEqual(['0001_a.sql', '0002_index.sql']);
    const idx = await query(db.url, "SELECT 1 FROM pg_indexes WHERE indexname = 'a_id_idx'");
    expect(idx).toHaveLength(1);
    const rows = await query<{ n: string }>(db.url, 'SELECT count(*) AS n FROM schema_migrations');
    expect(rows[0]?.n).toBe('2');
  });

  it('runs each "-- migrate:statement" part of a no-transaction file as its own statement, in order', async () => {
    const db = await freshDb();
    const dir = await fixtureDir({
      '0001_a.sql': 'CREATE TABLE a (id integer, v text);',
      // Two concurrent builds cannot share one query string: each needs to be sent alone.
      '0002_indexes.sql': [
        '-- migrate:no-transaction',
        '-- a comment before the first statement',
        'CREATE INDEX CONCURRENTLY IF NOT EXISTS a_id_idx ON a (id);',
        '-- migrate:statement',
        'CREATE INDEX CONCURRENTLY IF NOT EXISTS a_v_idx ON a (v);',
        '-- migrate:statement',
        '-- only a comment: not sent',
        '',
      ].join('\n'),
    });
    const result = await migrate({ databaseUrl: db.url, dir });
    expect(result.applied).toEqual(['0001_a.sql', '0002_indexes.sql']);
    const idx = await query<{ indexname: string }>(
      db.url,
      "SELECT indexname FROM pg_indexes WHERE tablename = 'a' ORDER BY 1",
    );
    expect(idx.map((r) => r.indexname)).toEqual(['a_id_idx', 'a_v_idx']);
  });

  it('a no-transaction file that fails part-way is not recorded, and running it again completes it', async () => {
    const db = await freshDb();
    const first = await fixtureDir({
      '0001_a.sql': 'CREATE TABLE a (id integer, v text);',
      '0002_indexes.sql':
        '-- migrate:no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS a_id_idx ON a (id);\n' +
        '-- migrate:statement\nCREATE INDEX CONCURRENTLY IF NOT EXISTS a_v_idx ON a (missing);\n',
    });
    await expect(migrate({ databaseUrl: db.url, dir: first })).rejects.toThrow(
      /0002_indexes\.sql failed/,
    );
    const applied = await query<{ n: string }>(
      db.url,
      'SELECT count(*) AS n FROM schema_migrations',
    );
    expect(applied[0]?.n).toBe('1');
    // The first part did run (nothing rolls it back), which is why every part must be idempotent.
    expect(
      await query(db.url, "SELECT 1 FROM pg_indexes WHERE indexname = 'a_id_idx'"),
    ).toHaveLength(1);
    const fixed = await fixtureDir({
      '0001_a.sql': 'CREATE TABLE a (id integer, v text);',
      '0002_indexes.sql':
        '-- migrate:no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS a_id_idx ON a (id);\n' +
        '-- migrate:statement\nCREATE INDEX CONCURRENTLY IF NOT EXISTS a_v_idx ON a (v);\n',
    });
    expect((await migrate({ databaseUrl: db.url, dir: fixed })).applied).toEqual([
      '0002_indexes.sql',
    ]);
  });

  it('the same statement without the directive fails inside the transaction', async () => {
    const db = await freshDb();
    const dir = await fixtureDir({
      '0001_a.sql': 'CREATE TABLE a (id integer);',
      '0002_index.sql': 'CREATE INDEX CONCURRENTLY a_id_idx ON a (id);\n',
    });
    await expect(migrate({ databaseUrl: db.url, dir })).rejects.toThrow(/0002_index\.sql failed/);
  });
});

describe('test helper cleanup and sweeper (real PostgreSQL)', () => {
  it('keeps cleaning up when one drop fails, then reports every failure', async () => {
    const real = await createTestDatabase();
    const dir = await mkdtemp(path.join(tmpdir(), 'tt-cleanup-'));
    const broken: TestDatabase = {
      name: 'broken',
      url: 'postgres://x/broken',
      drop: () => Promise.reject(new Error('boom')),
    };
    await expect(cleanupTestResources([broken, real], [dir])).rejects.toThrow(/boom/);
    const admin = loadAdminConfig().DATABASE_URL_ADMIN;
    expect(await query(admin, `SELECT 1 FROM pg_database WHERE datname = '${real.name}'`)).toEqual(
      [],
    );
    await expect(readdir(dir)).rejects.toThrow(/ENOENT/);
  });

  it('sweeps tt_test_* databases older than one hour and keeps recent ones', async () => {
    const admin = loadAdminConfig().DATABASE_URL_ADMIN;
    const recent = await createTestDatabase();
    const oldName = `tt_test_${(Date.now() - 2 * 3_600_000).toString(36)}_deadbeef`;
    const client = new pg.Client({ connectionString: admin });
    await client.connect();
    try {
      await client.query(`CREATE DATABASE "${oldName}"`);
      const swept = await sweepStaleTestDatabases(admin);
      expect(swept).toContain(oldName);
      expect(swept).not.toContain(recent.name);
      const left = await client.query('SELECT datname FROM pg_database WHERE datname = ANY($1)', [
        [oldName, recent.name],
      ]);
      expect(left.rows.map((r: { datname: string }) => r.datname)).toEqual([recent.name]);
    } finally {
      await client.end();
      await recent.drop();
    }
  });
});
