import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  loadAdminConfig,
  migrate,
  provisionLogins,
  provisionLoginsFromEnv,
  ProvisionError,
} from '../src';
import {
  cleanupTestResources,
  createTestDatabase,
  createTenancyTestDatabase,
  type TestDatabase,
} from '../src/testing';
import { unique, withClient } from './helpers';

const dbs: TestDatabase[] = [];
const dirs: string[] = [];
const roles: string[] = [];

afterAll(async () => {
  await cleanupTestResources(dbs, dirs);
  const { DATABASE_URL_ADMIN } = loadAdminConfig();
  await withClient(DATABASE_URL_ADMIN, async (c) => {
    for (const role of roles) await c.query(`drop role if exists "${role}"`);
  });
});

const MIGRATION_COUNT = 4;

describe('T9: migrations', () => {
  it('apply from zero and re-run as a no-op, leaving the roles intact', async () => {
    const db = await createTestDatabase();
    dbs.push(db);
    const first = await migrate({ databaseUrl: db.url });
    expect(first.applied).toHaveLength(MIGRATION_COUNT);
    const second = await migrate({ databaseUrl: db.url });
    expect(second.applied).toEqual([]);
    const roleRows = await withClient(db.url, (c) =>
      c.query(
        'select rolname, rolcanlogin, rolsuper, rolbypassrls from pg_roles where rolname in ($1, $2) order by 1',
        ['tt_app', 'tt_system'],
      ),
    );
    expect(roleRows.rows).toEqual([
      { rolname: 'tt_app', rolcanlogin: false, rolsuper: false, rolbypassrls: false },
      { rolname: 'tt_system', rolcanlogin: false, rolsuper: false, rolbypassrls: false },
    ]);
  });

  it('migrating several databases on one cluster at the same time works', async () => {
    const created = await Promise.all(Array.from({ length: 6 }, () => createTestDatabase()));
    dbs.push(...created);
    const results = await Promise.all(created.map((db) => migrate({ databaseUrl: db.url })));
    for (const r of results) expect(r.applied).toHaveLength(MIGRATION_COUNT);
  });

  it('the role-creation migration survives a race on roles that do not exist yet', async () => {
    // Roles are cluster-wide and shared with other test files, so rewrite the real 0002 migration to use
    // fresh role names and run it concurrently in several databases.
    const original = await readFile(
      path.join(process.cwd(), 'db/migrations/0002_roles.sql'),
      'utf8',
    );
    const suffix = unique('race')
      .replace(/[^a-z0-9]/gi, '_')
      .toLowerCase();
    const a = `tt_race_a_${suffix}`;
    const b = `tt_race_b_${suffix}`;
    roles.push(a, b);
    const rewritten = original.replace("ARRAY['tt_app', 'tt_system']", `ARRAY['${a}', '${b}']`);
    expect(rewritten).not.toBe(original);
    const dir = await mkdtemp(path.join(tmpdir(), 'tt-race-'));
    dirs.push(dir);
    await writeFile(path.join(dir, '0001_roles.sql'), rewritten);
    const created = await Promise.all(Array.from({ length: 8 }, () => createTestDatabase()));
    dbs.push(...created);
    const results = await Promise.allSettled(
      created.map((db) => migrate({ databaseUrl: db.url, dir })),
    );
    expect(results.map((r) => r.status)).toEqual(Array(8).fill('fulfilled'));
    const { DATABASE_URL_ADMIN } = loadAdminConfig();
    const found = await withClient(DATABASE_URL_ADMIN, (c) =>
      c.query<{ rolname: string }>(
        'select rolname from pg_roles where rolname = any($1) order by 1',
        [[a, b]],
      ),
    );
    expect(found.rows.map((r) => r.rolname)).toEqual([a, b]);
  });

  it('refuses to adopt a pre-existing role with unsafe attributes', async () => {
    const { DATABASE_URL_ADMIN } = loadAdminConfig();
    const name = `tt_unsafe_${unique('u')
      .replace(/[^a-z0-9]/gi, '_')
      .toLowerCase()}`;
    roles.push(name);
    await withClient(DATABASE_URL_ADMIN, (c) => c.query(`create role "${name}" login`));
    const original = await readFile(
      path.join(process.cwd(), 'db/migrations/0002_roles.sql'),
      'utf8',
    );
    const dir = await mkdtemp(path.join(tmpdir(), 'tt-unsafe-'));
    dirs.push(dir);
    await writeFile(
      path.join(dir, '0001_roles.sql'),
      original.replace("ARRAY['tt_app', 'tt_system']", `ARRAY['${name}']`),
    );
    const db = await createTestDatabase();
    dbs.push(db);
    await expect(migrate({ databaseUrl: db.url, dir })).rejects.toThrow(/unsafe attributes/);
  });
});

describe('db:provision-logins', () => {
  const { DATABASE_URL_ADMIN } = loadAdminConfig();
  const mk = (): { app: string; system: string } => {
    const tag = unique('pl')
      .replace(/[^a-z0-9]/gi, '_')
      .toLowerCase();
    const names = { app: `tt_pl_app_${tag}`, system: `tt_pl_sys_${tag}` };
    roles.push(names.app, names.system);
    return names;
  };
  const urlFor = (db: TestDatabase, user: string, password: string): string => {
    const u = new URL(db.url);
    u.username = user;
    u.password = password;
    return u.toString();
  };
  const canLogin = async (url: string): Promise<boolean> => {
    try {
      await withClient(url, (c) => c.query('select 1'));
      return true;
    } catch {
      return false;
    }
  };

  it('creates logins that are members of exactly their group, and is idempotent', async () => {
    const t = await createTenancyTestDatabase();
    dbs.push(t);
    const n = mk();
    const specs = [
      { name: n.app, password: 'pw-one', group: 'tt_app' as const },
      { name: n.system, password: 'pw-one', group: 'tt_system' as const },
    ];
    await provisionLogins(DATABASE_URL_ADMIN, specs);
    await provisionLogins(DATABASE_URL_ADMIN, specs);
    expect(await canLogin(urlFor(t, n.app, 'pw-one'))).toBe(true);
    const groups = await withClient(DATABASE_URL_ADMIN, (c) =>
      c.query<{ member: string; grp: string }>(
        `select u.rolname as member, r.rolname as grp from pg_auth_members m
           join pg_roles r on r.oid = m.roleid join pg_roles u on u.oid = m.member
          where u.rolname = any($1) order by 1`,
        [[n.app, n.system]],
      ),
    );
    expect(groups.rows).toEqual([
      { member: n.app, grp: 'tt_app' },
      { member: n.system, grp: 'tt_system' },
    ]);
    const attrs = await withClient(DATABASE_URL_ADMIN, (c) =>
      c.query(
        'select rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole from pg_roles where rolname = $1',
        [n.app],
      ),
    );
    expect(attrs.rows[0]).toEqual({
      rolcanlogin: true,
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
    });
  });

  it('updates the password of an existing login (old password stops working)', async () => {
    const t = await createTenancyTestDatabase();
    dbs.push(t);
    const n = mk();
    const spec = (password: string) => [
      { name: n.app, password, group: 'tt_app' as const },
      { name: n.system, password: `${password}-s`, group: 'tt_system' as const },
    ];
    await provisionLogins(DATABASE_URL_ADMIN, spec('first'));
    await provisionLogins(DATABASE_URL_ADMIN, spec(`se'cond "quoted" \\ pw`));
    expect(await canLogin(urlFor(t, n.app, 'first'))).toBe(false);
    expect(await canLogin(urlFor(t, n.app, `se'cond "quoted" \\ pw`))).toBe(true);
  });

  it('moves a login out of the other group instead of leaving it in both', async () => {
    const n = mk();
    await provisionLogins(DATABASE_URL_ADMIN, [
      { name: n.app, password: 'p', group: 'tt_system' },
      { name: n.system, password: 'p', group: 'tt_app' },
    ]);
    await provisionLogins(DATABASE_URL_ADMIN, [
      { name: n.app, password: 'p', group: 'tt_app' },
      { name: n.system, password: 'p', group: 'tt_system' },
    ]);
    const groups = await withClient(DATABASE_URL_ADMIN, (c) =>
      c.query<{ member: string; grp: string }>(
        `select u.rolname as member, r.rolname as grp from pg_auth_members m
           join pg_roles r on r.oid = m.roleid join pg_roles u on u.oid = m.member
          where u.rolname = any($1) order by 1`,
        [[n.app, n.system]],
      ),
    );
    expect(groups.rows).toEqual([
      { member: n.app, grp: 'tt_app' },
      { member: n.system, grp: 'tt_system' },
    ]);
  });

  it('is safe to run concurrently', async () => {
    const n = mk();
    const specs = [
      { name: n.app, password: 'pw', group: 'tt_app' as const },
      { name: n.system, password: 'pw', group: 'tt_system' as const },
    ];
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => provisionLogins(DATABASE_URL_ADMIN, specs)),
    );
    expect(results.map((r) => r.status)).toEqual(Array(6).fill('fulfilled'));
  });

  it('rejects reserved names, empty passwords and identical logins before touching the database', async () => {
    for (const name of ['tt_owner', 'postgres', 'tt_app', 'tt_system', 'pg_monitor', 'PostgreS']) {
      await expect(
        provisionLogins(DATABASE_URL_ADMIN, [{ name, password: 'p', group: 'tt_app' }]),
        name,
      ).rejects.toBeInstanceOf(ProvisionError);
    }
    await expect(
      provisionLogins(DATABASE_URL_ADMIN, [{ name: 'x_login', password: '', group: 'tt_app' }]),
    ).rejects.toBeInstanceOf(ProvisionError);
    await expect(
      provisionLogins(DATABASE_URL_ADMIN, [
        { name: 'same_login', password: 'p', group: 'tt_app' },
        { name: 'same_login', password: 'p', group: 'tt_system' },
      ]),
    ).rejects.toBeInstanceOf(ProvisionError);
  });

  it('provisionLoginsFromEnv reads names and passwords from the runtime URLs', async () => {
    const t = await createTenancyTestDatabase();
    dbs.push(t);
    const n = mk();
    const names = await provisionLoginsFromEnv({
      DATABASE_URL_ADMIN,
      DATABASE_URL: urlFor(t, n.app, 'p@ss/word:1'),
      DATABASE_URL_SYSTEM: urlFor(t, n.system, 'other pw'),
    });
    expect(names).toEqual([n.app, n.system]);
    expect(await canLogin(urlFor(t, n.app, 'p@ss/word:1'))).toBe(true);
    expect(await canLogin(urlFor(t, n.system, 'other pw'))).toBe(true);
    await expect(provisionLoginsFromEnv({ DATABASE_URL_ADMIN })).rejects.toThrow(
      /DATABASE_URL: missing/,
    );
  });

  it('never echoes the password in errors', async () => {
    let message = '';
    try {
      await provisionLogins(DATABASE_URL_ADMIN, [
        { name: 'tt_owner', password: 'SuperSecret123', group: 'tt_app' },
      ]);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toContain('SuperSecret123');
  });
});
