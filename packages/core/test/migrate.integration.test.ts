import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { loadAdminConfig } from '../src/config';
import { migrate, MigrationError } from '../src/migrate';
import { createDatabaseIfMissing } from '../src/migrate/create-db';
import { createTestDatabase, type TestDatabase } from '../src/testing';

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
    for (const db of dbs) await db.drop();
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  it('fails loudly instead of skipping when DATABASE_URL_ADMIN is not set', async () => {
    await expect(createTestDatabase({})).rejects.toThrow(/DATABASE_URL_ADMIN: missing/);
  });

  it('migrates a fresh database from zero with the real baseline and installs the extensions', async () => {
    const db = await freshDb();
    const result = await migrate({ databaseUrl: db.url });
    expect(result.applied).toEqual(['0001_baseline.sql']);
    const ext = await query<{ extname: string }>(
      db.url,
      "SELECT extname FROM pg_extension WHERE extname IN ('pgcrypto','pg_trgm') ORDER BY extname",
    );
    expect(ext.map((r) => r.extname)).toEqual(['pg_trgm', 'pgcrypto']);
    const rows = await query<{ version: number; name: string; checksum: string }>(
      db.url,
      'SELECT version, name, checksum FROM schema_migrations',
    );
    expect(rows).toHaveLength(1);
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
      expect(result.applied).toEqual(['0001_baseline.sql']);
    } finally {
      await throwaway.drop();
    }
  });
});
