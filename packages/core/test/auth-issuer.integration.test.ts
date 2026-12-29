import { copyFile, mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../src';
import { migrate } from '../src/migrate';
import {
  cleanupTestResources,
  createTestDatabase,
  type TenancyTestDatabase,
  type TestDatabase,
} from '../src/testing';
import { newTenancyDb, unique, withClient } from './helpers';

const ISSUER_A = 'https://tenant-a.eu.auth0.com/';
const ISSUER_B = 'https://tenant-b.eu.auth0.com/';
const MIGRATIONS = path.resolve(import.meta.dirname, '../../../db/migrations');

const tenancy: TenancyTestDatabase[] = [];
const plain: TestDatabase[] = [];
const dirs: string[] = [];
let t: TenancyTestDatabase;
let db: Database;

beforeAll(async () => {
  ({ t, db } = await newTenancyDb(tenancy));
});

afterAll(async () => {
  await db.close();
  await cleanupTestResources([...tenancy, ...plain], dirs);
});

describe('a user is the pair (issuer, subject)', () => {
  it('a user created under one issuer cannot be signed into through another with the same sub', async () => {
    const sub = unique('sub');
    const first = await db.system.upsertUser(ISSUER_A, sub, 'first@example.com', true);
    const agencyId = await db.system.createAgency({
      userId: first.userId,
      name: 'Issuer A agency',
      slug: unique('issuer-a').toLowerCase().replace(/_/g, '-'),
    });
    const other = await db.system.upsertUser(ISSUER_B, sub, 'first@example.com', true);
    expect(other.userId).not.toBe(first.userId);
    expect(await db.system.listMemberships(other.userId)).toEqual([]);
    expect((await db.system.listMemberships(first.userId)).map((m) => m.agencyId)).toEqual([
      agencyId,
    ]);
    // The first issuer still reaches the first user, and the other issuer's sign-in changed nothing on it.
    const again = await db.system.upsertUser(ISSUER_A, sub, 'first@example.com', true);
    expect(again.userId).toBe(first.userId);
  });

  it('refuses a missing or blank issuer', async () => {
    for (const issuer of ['', '   ', null as unknown as string]) {
      await expect(
        db.system.upsertUser(issuer, unique('sub'), 'blank@example.com', true),
      ).rejects.toMatchObject({ code: 'invalid_input' });
    }
  });

  it('has no function left that finds a user by subject alone', async () => {
    const { rows } = await withClient(t.ownerUrl, (c) =>
      c.query<{ args: string }>(
        `select pg_get_function_identity_arguments(oid) as args from pg_proc
          where proname = 'system_upsert_user'`,
      ),
    );
    expect(rows).toEqual([
      {
        args: 'p_auth_issuer text, p_auth_subject text, p_email text, p_email_verified boolean',
      },
    ]);
  });
});

describe('migration 0034 and users stored before it', () => {
  async function query(url: string, sql: string): Promise<Record<string, unknown>[]> {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      return (await client.query<Record<string, unknown>>(sql)).rows;
    } finally {
      await client.end();
    }
  }

  async function oldDatabase(withUser = true): Promise<TestDatabase> {
    const dir = await mkdtemp(path.join(tmpdir(), 'tt-before-0034-'));
    dirs.push(dir);
    for (const file of await readdir(MIGRATIONS)) {
      if (file < '0034') await copyFile(path.join(MIGRATIONS, file), path.join(dir, file));
    }
    const old = await createTestDatabase();
    plain.push(old);
    await migrate({ databaseUrl: old.url, dir });
    if (withUser) {
      await query(
        old.url,
        "insert into users (auth_subject, email) values ('s', 'old@example.com')",
      );
    }
    return old;
  }

  const functions = (url: string): Promise<Record<string, unknown>[]> =>
    query(
      url,
      `select pronargs::int as args, prosecdef as definer, proconfig as config,
              has_function_privilege('tt_system', oid, 'execute') as system,
              has_function_privilege('tt_app', oid, 'execute') as app,
              exists (select 1 from aclexplode(proacl) a where a.grantee = 0) as public
         from pg_proc where proname = 'system_upsert_user' order by pronargs`,
    );

  it('binds them to the configured issuer', async () => {
    const old = await oldDatabase();
    await migrate({ databaseUrl: old.url, dir: MIGRATIONS, authIssuer: ISSUER_A });
    expect(await query(old.url, 'select auth_issuer from users')).toEqual([
      { auth_issuer: ISSUER_A },
    ]);
  });

  it('fails, changing nothing, when there are users and no issuer is configured', async () => {
    const old = await oldDatabase();
    for (const authIssuer of [undefined, '', '   ']) {
      await expect(
        migrate({
          databaseUrl: old.url,
          dir: MIGRATIONS,
          ...(authIssuer === undefined ? {} : { authIssuer }),
        }),
      ).rejects.toMatchObject({ migration: '0034_users_auth_issuer.sql', sqlstate: 'TT034' });
    }
    expect(await query(old.url, 'select * from users')).not.toHaveProperty('0.auth_issuer');
    expect((await functions(old.url)).map((f) => f.args)).toEqual([3]);
    // Once the issuer is given, the same database migrates.
    await migrate({ databaseUrl: old.url, dir: MIGRATIONS, authIssuer: ISSUER_A });
    expect(await query(old.url, 'select auth_issuer from users')).toEqual([
      { auth_issuer: ISSUER_A },
    ]);
  });

  it('migrates a database with no users without an issuer, and creates no shim', async () => {
    const old = await oldDatabase(false);
    const result = await migrate({ databaseUrl: old.url, dir: MIGRATIONS });
    expect(result.applied).toContain('0034_users_auth_issuer.sql');
    expect((await functions(old.url)).map((f) => f.args)).toEqual([4]);
  });

  it('keeps the three-argument function for the previous release, meaning the issuer of the migration', async () => {
    const old = await oldDatabase();
    // A quote in the issuer must stay part of the value, not of the function's source.
    const issuer = "https://tenant-a.eu.auth0.com/it's/";
    await migrate({ databaseUrl: old.url, dir: MIGRATIONS, authIssuer: issuer });

    const restricted = {
      definer: true,
      config: ['search_path=pg_catalog, public, pg_temp'],
      system: true,
      app: false,
      public: false,
    };
    expect(await functions(old.url)).toEqual([
      { args: 3, ...restricted },
      { args: 4, ...restricted },
    ]);

    // The previous release signs the existing person in, and a new one, both under that issuer.
    const [existing] = await query(old.url, 'select id from users');
    expect(
      await query(old.url, "select * from system_upsert_user('s', 'old@example.com', true)"),
    ).toEqual([{ o_user_id: existing?.id, o_email: 'old@example.com', o_email_verified: true }]);
    await query(old.url, "select * from system_upsert_user('new', 'new@example.com', true)");
    expect(
      await query(old.url, 'select auth_subject, auth_issuer from users order by auth_subject'),
    ).toEqual([
      { auth_subject: 'new', auth_issuer: issuer },
      { auth_subject: 's', auth_issuer: issuer },
    ]);
  });
});
