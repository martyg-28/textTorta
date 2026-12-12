import { readdirSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

/** Every migration file in the repository: the count follows the directory, not a number kept here. */
const MIGRATION_COUNT = readdirSync(
  path.resolve(import.meta.dirname, '../../../db/migrations'),
).filter((f) => f.endsWith('.sql')).length;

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

  describe('refuses to adopt an existing role that is not a plain login', () => {
    const admin = async <T>(fn: (c: pg.Client) => Promise<T>): Promise<T> =>
      withClient(DATABASE_URL_ADMIN, fn);
    const mkExisting = async (label: string, attrs = 'login'): Promise<string> => {
      const name = `tt_pv_${label}_${unique('x')
        .replace(/[^a-z0-9]/gi, '_')
        .toLowerCase()}`;
      roles.push(name);
      await admin((c) => c.query(`create role "${name}" ${attrs} password 'old-pw'`));
      return name;
    };
    // Throwaway group roles: this block never grants anything to, or revokes anything from, the cluster-wide
    // tt_app and tt_system, which other test files use at the same time.
    const mkGroup = async (label: string): Promise<string> => {
      const name = `tt_pv_g${label}_${unique('x')
        .replace(/[^a-z0-9]/gi, '_')
        .toLowerCase()}`;
      roles.push(name);
      await admin((c) => c.query(`create role "${name}" nologin`));
      return name;
    };
    let appGroup = '';
    let sysGroup = '';
    const attempt = async (name: string, group: string = appGroup): Promise<string> => {
      try {
        await provisionLogins(DATABASE_URL_ADMIN, [{ name, password: 'new-pw', group }]);
      } catch (e) {
        expect(e).toBeInstanceOf(ProvisionError);
        return (e as Error).message;
      }
      throw new Error(`provisioning adopted ${name}`);
    };
    let loginDb: TestDatabase;
    beforeAll(async () => {
      loginDb = await createTestDatabase();
      dbs.push(loginDb);
      appGroup = await mkGroup('app');
      sysGroup = await mkGroup('sys');
    });
    /** No runtime group membership was granted and the old password still works, the new one does not. */
    const untouched = async (name: string): Promise<void> => {
      const groups = await admin((c) =>
        c.query(
          `select 1 from pg_auth_members m join pg_roles g on g.oid = m.roleid
            join pg_roles u on u.oid = m.member
           where u.rolname = $1 and g.rolname in ($2, $3)`,
          [name, appGroup, sysGroup],
        ),
      );
      expect(groups.rowCount).toBe(0);
      expect(await canLogin(urlFor(loginDb, name, 'old-pw'))).toBe(true);
      expect(await canLogin(urlFor(loginDb, name, 'new-pw'))).toBe(false);
    };

    it('a role that is a member of another group', async () => {
      const other = await mkExisting('othergrp', 'nologin');
      const name = await mkExisting('member');
      await admin((c) => c.query(`grant "${other}" to "${name}"`));
      expect(await attempt(name)).toMatch(new RegExp(`member of other roles \\(${other}\\)`));
      await untouched(name);
    });

    it('a login that already belongs to the other runtime group', async () => {
      const name = await mkExisting('wronggroup');
      await admin((c) => c.query(`grant "${sysGroup}" to "${name}"`));
      expect(await attempt(name, appGroup)).toMatch(
        new RegExp(`member of other roles \\(${sysGroup}\\)`),
      );
      // The same role is fine for the group it is already in.
      await provisionLogins(DATABASE_URL_ADMIN, [{ name, password: 'ok-pw', group: sysGroup }]);
    });

    it('a role that owns an object, in any database', async () => {
      const name = await mkExisting('owner');
      const db = await createTestDatabase();
      dbs.push(db);
      await admin((c) => c.query(`grant "${name}" to current_user with set true`));
      await withClient(db.url, (c) => c.query(`create schema owned authorization "${name}"`));
      // Owned by the role in a database other than the one the admin connection is in.
      expect(await attempt(name)).toMatch(/owns objects/);
      await untouched(name);
    });

    it('a role with CREATEDB or CREATEROLE', async () => {
      const createDb = await mkExisting('cdb', 'login createdb');
      expect(await attempt(createDb)).toMatch(/elevated attributes \(CREATEDB\)/);
      const createRole = await mkExisting('crole', 'login createrole');
      expect(await attempt(createRole)).toMatch(/elevated attributes \(CREATEROLE\)/);
      await untouched(createDb);
      await untouched(createRole);
    });

    it('the role of the admin connection itself', async () => {
      const adminRole = await mkExisting('adminrole', 'login createrole');
      await admin((c) => c.query(`grant "${appGroup}" to "${adminRole}" with admin option`));
      const u = new URL(DATABASE_URL_ADMIN);
      u.username = adminRole;
      u.password = 'old-pw';
      let message = '';
      try {
        await provisionLogins(u.toString(), [
          { name: adminRole, password: 'new-pw', group: appGroup },
        ]);
      } catch (e) {
        expect(e).toBeInstanceOf(ProvisionError);
        message = (e as Error).message;
      }
      expect(message).toMatch(/is the role of the admin connection itself/);
      expect(await canLogin(urlFor(loginDb, adminRole, 'old-pw'))).toBe(true);
      expect(await canLogin(urlFor(loginDb, adminRole, 'new-pw'))).toBe(false);
    });

    it('refuses everything before changing anything: an acceptable spec before a refused one is left alone', async () => {
      const fresh = await mkExisting('fresh');
      const bad = await mkExisting('badone', 'login createdb');
      await expect(
        provisionLogins(DATABASE_URL_ADMIN, [
          { name: fresh, password: 'new-pw', group: appGroup },
          { name: bad, password: 'new-pw', group: sysGroup },
        ]),
      ).rejects.toBeInstanceOf(ProvisionError);
      await untouched(fresh);
    });

    it('does not echo the password in the refusal', async () => {
      const name = await mkExisting('quiet', 'login createdb');
      expect(await attempt(name)).not.toContain('new-pw');
    });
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
