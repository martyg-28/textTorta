import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostureError, createDatabase, loadAdminConfig, readPosture, type Database } from '../src';
import pg from 'pg';
import {
  cleanupTestResources,
  createTenancyTestDatabase,
  type TenancyTestDatabase,
} from '../src/testing';
import { unique, withClient } from './helpers';

const dbs: TenancyTestDatabase[] = [];
const roles: string[] = [];
let t: TenancyTestDatabase;
const { DATABASE_URL_ADMIN } = loadAdminConfig();

const tag = unique('pst')
  .replace(/[^a-z0-9]/gi, '_')
  .toLowerCase();
const roleName = (label: string): string => `tt_pst_${label}_${tag}`;
// This file never touches the cluster-wide tt_app and tt_system roles (other test files use them in
// parallel): it builds its own uniquely named group roles and tells createDatabase to expect those.
const APP_GROUP = `tt_pst_gapp_${tag}`;
const SYS_GROUP = `tt_pst_gsys_${tag}`;
const groupRoles = { app: APP_GROUP, system: SYS_GROUP };
const urlFor = (user: string): string => {
  const u = new URL(t.url);
  u.username = user;
  u.password = 'pw';
  return u.toString();
};

/** Create a role (cluster-wide, dropped in afterAll) as the admin connection. */
async function mkRole(label: string, attrs: string, groups: string[] = []): Promise<string> {
  const name = roleName(label);
  roles.push(name);
  await withClient(DATABASE_URL_ADMIN, async (c) => {
    await c.query(`create role "${name}" ${attrs} password 'pw'`);
    for (const g of groups) await c.query(`grant "${g}" to "${name}"`);
  });
  return name;
}

async function mkGroup(label: string, memberOf: string[] = []): Promise<string> {
  const name = roleName(label);
  roles.push(name);
  await withClient(DATABASE_URL_ADMIN, async (c) => {
    await c.query(`create role "${name}" nologin`);
    for (const g of memberOf) await c.query(`grant "${g}" to "${name}"`);
  });
  return name;
}

const GOOD_SYSTEM = (): string => urlFor(roleName('sys'));

/** The problems createDatabase reports, or fails the test if it connects. */
async function rejection(appUrl: string, systemUrl: string): Promise<string> {
  let db: Database | undefined;
  try {
    db = await createDatabase(
      { DATABASE_URL: appUrl, DATABASE_URL_SYSTEM: systemUrl },
      { max: 1, groupRoles },
    );
  } catch (e) {
    expect(e).toBeInstanceOf(PostureError);
    return (e as PostureError).message;
  }
  await db.close();
  throw new Error('createDatabase accepted an unsafe connection');
}

beforeAll(async () => {
  t = await createTenancyTestDatabase();
  dbs.push(t);
  for (const group of [APP_GROUP, SYS_GROUP]) {
    roles.push(group);
    await withClient(DATABASE_URL_ADMIN, (c) => c.query(`create role "${group}" nologin`));
  }
  await mkRole('sys', 'login', [SYS_GROUP]);
});

afterAll(async () => {
  await cleanupTestResources(dbs, []);
  await withClient(DATABASE_URL_ADMIN, async (c) => {
    for (const r of roles) await c.query(`drop role if exists "${r}"`);
  });
});

describe('D7: pool posture is decided by the database, in every TT_ENV', () => {
  it('accepts unprivileged members of exactly their group, and reports them', async () => {
    const app = await mkRole('ok', 'login', [APP_GROUP]);
    const db = await createDatabase(
      { DATABASE_URL: urlFor(app), DATABASE_URL_SYSTEM: GOOD_SYSTEM() },
      { groupRoles },
    );
    try {
      expect(await readPosture(db.app)).toMatchObject({
        user: app,
        memberOf: [APP_GROUP],
        ownedRelations: 0,
      });
      expect(await readPosture(db.systemPool)).toMatchObject({
        user: roleName('sys'),
        memberOf: [SYS_GROUP],
      });
    } finally {
      await db.close();
    }
  });

  it('rejects the migration owner, whatever it is called', async () => {
    const message = await rejection(t.ownerUrl, GOOD_SYSTEM());
    expect(message).toMatch(/owns \d+ relation/);
    expect(message).toMatch(/has CREATEDB/);
    expect(message).toMatch(/has CREATEROLE/);
    expect(message).toMatch(/owns the database/);
    expect(message).toMatch(/also a member of/);
    const asSystem = await rejection(urlFor(roleName('ok')), t.ownerUrl);
    expect(asSystem).toMatch(/the tt_system pool connects as "tt_owner"/);
  });

  it('rejects a login with CREATEDB or CREATEROLE', async () => {
    const createDb = await mkRole('cdb', 'login createdb', [APP_GROUP]);
    expect(await rejection(urlFor(createDb), GOOD_SYSTEM())).toMatch(/has CREATEDB/);
    const createRole = await mkRole('crole', 'login createrole', [APP_GROUP]);
    expect(await rejection(urlFor(createRole), GOOD_SYSTEM())).toMatch(/has CREATEROLE/);
  });

  it('rejects membership of any other role, direct or inherited', async () => {
    const extra = await mkGroup('extra');
    const direct = await mkRole('direct', 'login', [APP_GROUP, extra]);
    expect(await rejection(urlFor(direct), GOOD_SYSTEM())).toMatch(
      new RegExp(`also a member of ${extra}`),
    );
    const top = await mkGroup('top');
    const mid = await mkGroup('mid', [top]);
    const inherited = await mkRole('inherit', 'login', [APP_GROUP, mid]);
    const message = await rejection(urlFor(inherited), GOOD_SYSTEM());
    expect(message).toContain(mid);
    expect(message).toContain(top);
    // The group role itself must not be a member of anything either.
    const viaGroup = await mkRole('viagroup', 'login', [APP_GROUP]);
    await withClient(DATABASE_URL_ADMIN, (c) => c.query(`grant "${top}" to "${APP_GROUP}"`));
    try {
      expect(await rejection(urlFor(viaGroup), GOOD_SYSTEM())).toContain(top);
    } finally {
      await withClient(DATABASE_URL_ADMIN, (c) => c.query(`revoke "${top}" from "${APP_GROUP}"`));
    }
  });

  it('rejects the wrong group, both groups and no group', async () => {
    expect(await rejection(GOOD_SYSTEM(), GOOD_SYSTEM())).toMatch(
      new RegExp(`not a member of ${APP_GROUP}`),
    );
    const both = await mkRole('both', 'login', [APP_GROUP, SYS_GROUP]);
    expect(await rejection(urlFor(both), GOOD_SYSTEM())).toMatch(
      new RegExp(`also a member of ${SYS_GROUP}`),
    );
    const none = await mkRole('none', 'login');
    expect(await rejection(urlFor(none), GOOD_SYSTEM())).toMatch(
      new RegExp(`not a member of ${APP_GROUP}`),
    );
    const appAsSystem = await rejection(urlFor(roleName('ok')), urlFor(roleName('ok')));
    expect(appAsSystem).toMatch(/the tt_system pool connects as/);
  });

  it('rejects two pools that use the same user', async () => {
    const message = await rejection(urlFor(roleName('ok')), urlFor(roleName('ok')));
    expect(message).toMatch(/must connect as different users/);
  });

  it('rejects a login that owns a relation, a function or a schema', async () => {
    for (const [label, ddl, expected] of [
      [
        'ownrel',
        (n: string) =>
          `create table public.owned_by_${n} (id int); alter table public.owned_by_${n} owner to "${n}"`,
        /owns 1 relation/,
      ],
      [
        'ownfn',
        (n: string) =>
          `create function public.fn_${n}() returns int language sql as 'select 1'; alter function public.fn_${n}() owner to "${n}"`,
        /owns 1 function/,
      ],
      ['ownsch', (n: string) => `create schema sch_${n} authorization "${n}"`, /owns 1 schema/],
    ] as const) {
      const name = await mkRole(label, 'login', [APP_GROUP]);
      await withClient(DATABASE_URL_ADMIN, (c) =>
        c.query(`grant "${name}" to current_user with set true`),
      );
      await withClient(t.ownerUrl, async (c) => {
        await c.query(`grant create on schema public to "${name}"`);
        await c.query(ddl(name));
      });
      expect(await rejection(urlFor(name), GOOD_SYSTEM()), label).toMatch(expected);
    }
  });

  it('rejects a connection whose role was switched behind the URL (session user differs)', async () => {
    const target = await mkRole('switch', 'nologin', [APP_GROUP]);
    const login = await mkRole('switcher', 'login', [APP_GROUP, target]);
    // A per-role default (not a URL parameter, which the guard now refuses) switches the role at login.
    await withClient(DATABASE_URL_ADMIN, (c) =>
      c.query(`alter role "${login}" set role = "${target}"`),
    );
    const message = await rejection(urlFor(login), GOOD_SYSTEM());
    expect(message).toMatch(/not the session user/);
  });

  it('F6: rejects a login whose membership of the app group does not inherit (pg_has_role USAGE, not just MEMBER)', async () => {
    const login = await mkRole('noinherit', 'login');
    await withClient(DATABASE_URL_ADMIN, (c) =>
      c.query(`grant "${APP_GROUP}" to "${login}" with inherit false`),
    );
    const member = await withClient(DATABASE_URL_ADMIN, (c) =>
      c.query<{ m: boolean; u: boolean }>(
        `select pg_has_role($1, $2, 'MEMBER') as m, pg_has_role($1, $2, 'USAGE') as u`,
        [login, APP_GROUP],
      ),
    );
    // The point of the test: MEMBER alone would have accepted this login.
    expect(member.rows[0]).toEqual({ m: true, u: false });
    expect(await rejection(urlFor(login), GOOD_SYSTEM())).toMatch(
      /does not inherit its privileges \(pg_has_role USAGE is false\)/,
    );
  });

  it('F6: rejects a connection that starts with the tenant context already set (PGOPTIONS)', async () => {
    const app = await mkRole('preset', 'login', [APP_GROUP]);
    const agency = '00000000-0000-4000-8000-0000000000aa';
    const saved = process.env.PGOPTIONS;
    const settings = ['app.actor_kind', 'app.agency_id', 'app.user_id'];
    try {
      process.env.PGOPTIONS = `-c app.agency_id=${agency} -c app.user_id=${agency} -c app.actor_kind=system`;
      const message = await rejection(urlFor(app), GOOD_SYSTEM());
      expect(message).toContain(
        `starts with ${settings.join(', ')} already set on a fresh connection`,
      );
      expect(message).not.toContain(agency);
      // The system pool is checked the same way.
      process.env.PGOPTIONS = '-c app.agency_id=x';
      expect(await rejection(GOOD_SYSTEM(), GOOD_SYSTEM())).toMatch(
        /the tt_system pool.*starts with app\.agency_id already set/,
      );
    } finally {
      if (saved === undefined) delete process.env.PGOPTIONS;
      else process.env.PGOPTIONS = saved;
    }
    // Without it the same login is accepted, and readPosture sees nothing preset.
    const db = await createDatabase(
      { DATABASE_URL: urlFor(app), DATABASE_URL_SYSTEM: GOOD_SYSTEM() },
      { groupRoles },
    );
    try {
      expect(await readPosture(db.app)).toMatchObject({
        presetContext: [],
        inheritsFrom: [APP_GROUP],
      });
    } finally {
      await db.close();
    }
  });

  it('rejects URLs that override user, password or host, or name no user, before connecting', async () => {
    const good = urlFor(roleName('ok'));
    for (const [url, expected] of [
      [`${good}?user=${t.name}`, /DATABASE_URL must not use the query parameter\(s\) user/],
      [`${good}?password=x`, /must not use the query parameter\(s\) password/],
      [`${good}?host=127.0.0.2`, /must not use the query parameter\(s\) host/],
      [
        `${good}?options=-c%20app.agency_id%3D00000000-0000-4000-8000-000000000001`,
        /DATABASE_URL must not use the query parameter\(s\) options/,
      ],
      [`${good}?statement_timeout=0`, /must not use the query parameter\(s\) statement_timeout/],
      ['postgres://127.0.0.1:5432/x', /DATABASE_URL must name a database user/],
      ['postgres://:pw@127.0.0.1:5432/x', /DATABASE_URL must name a database user/],
    ] as const) {
      expect(await rejection(url, GOOD_SYSTEM()), url.replace(/pw/, '***')).toMatch(expected);
    }
    expect(await rejection(good, `${GOOD_SYSTEM()}?user=postgres`)).toMatch(
      /DATABASE_URL_SYSTEM must not use the query parameter\(s\) user/,
    );
    expect(await rejection(good, `${GOOD_SYSTEM()}?options=-c%20app.user_id%3Dx`)).toMatch(
      /DATABASE_URL_SYSTEM must not use the query parameter\(s\) options/,
    );
    // The allowlisted parameters are accepted.
    const db = await createDatabase(
      {
        DATABASE_URL: `${good}?application_name=tt-test&connect_timeout=5&sslmode=disable`,
        DATABASE_URL_SYSTEM: GOOD_SYSTEM(),
      },
      { groupRoles },
    );
    await db.close();
  });

  it('closes the pools it opened when it refuses', async () => {
    const before = await withClient(DATABASE_URL_ADMIN, (c) =>
      c.query<{ n: number }>('select count(*)::int as n from pg_stat_activity where datname = $1', [
        t.name,
      ]),
    );
    await rejection(t.ownerUrl, GOOD_SYSTEM());
    await new Promise((r) => setTimeout(r, 200));
    const after = await withClient(DATABASE_URL_ADMIN, (c) =>
      c.query<{ n: number }>('select count(*)::int as n from pg_stat_activity where datname = $1', [
        t.name,
      ]),
    );
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
  });

  it('a pool that cannot connect at all fails creation with the connection error', async () => {
    const unreachable = new pg.Pool({ connectionString: urlFor(roleName('ok')), max: 1 });
    await unreachable.end();
    await expect(
      createDatabase(
        {
          DATABASE_URL: urlFor(roleName('ok')).replace('pw', 'wrong-password'),
          DATABASE_URL_SYSTEM: GOOD_SYSTEM(),
        },
        { groupRoles },
      ),
    ).rejects.toMatchObject({ code: '28P01' });
  });
});
