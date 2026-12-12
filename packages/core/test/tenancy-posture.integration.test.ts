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
    db = await createDatabase({ DATABASE_URL: appUrl, DATABASE_URL_SYSTEM: systemUrl }, { max: 1 });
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
  await mkRole('sys', 'login', ['tt_system']);
});

afterAll(async () => {
  await cleanupTestResources(dbs, []);
  await withClient(DATABASE_URL_ADMIN, async (c) => {
    for (const r of roles) await c.query(`drop role if exists "${r}"`);
  });
});

describe('D7: pool posture is decided by the database, in every TT_ENV', () => {
  it('accepts unprivileged members of exactly their group, and reports them', async () => {
    const app = await mkRole('ok', 'login', ['tt_app']);
    const db = await createDatabase({
      DATABASE_URL: urlFor(app),
      DATABASE_URL_SYSTEM: GOOD_SYSTEM(),
    });
    try {
      expect(await readPosture(db.app)).toMatchObject({
        user: app,
        memberOf: ['tt_app'],
        ownedRelations: 0,
      });
      expect(await readPosture(db.systemPool)).toMatchObject({
        user: roleName('sys'),
        memberOf: ['tt_system'],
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
    const createDb = await mkRole('cdb', 'login createdb', ['tt_app']);
    expect(await rejection(urlFor(createDb), GOOD_SYSTEM())).toMatch(/has CREATEDB/);
    const createRole = await mkRole('crole', 'login createrole', ['tt_app']);
    expect(await rejection(urlFor(createRole), GOOD_SYSTEM())).toMatch(/has CREATEROLE/);
  });

  it('rejects membership of any other role, direct or inherited', async () => {
    const extra = await mkGroup('extra');
    const direct = await mkRole('direct', 'login', ['tt_app', extra]);
    expect(await rejection(urlFor(direct), GOOD_SYSTEM())).toMatch(
      new RegExp(`also a member of ${extra}`),
    );
    const top = await mkGroup('top');
    const mid = await mkGroup('mid', [top]);
    const inherited = await mkRole('inherit', 'login', ['tt_app', mid]);
    const message = await rejection(urlFor(inherited), GOOD_SYSTEM());
    expect(message).toContain(mid);
    expect(message).toContain(top);
    // The group role itself must not be a member of anything either.
    const viaGroup = await mkRole('viagroup', 'login', ['tt_app']);
    await withClient(DATABASE_URL_ADMIN, (c) => c.query(`grant "${top}" to tt_app`));
    try {
      expect(await rejection(urlFor(viaGroup), GOOD_SYSTEM())).toContain(top);
    } finally {
      await withClient(DATABASE_URL_ADMIN, (c) => c.query(`revoke "${top}" from tt_app`));
    }
  });

  it('rejects the wrong group, both groups and no group', async () => {
    expect(await rejection(GOOD_SYSTEM(), GOOD_SYSTEM())).toMatch(/not a member of tt_app/);
    const both = await mkRole('both', 'login', ['tt_app', 'tt_system']);
    expect(await rejection(urlFor(both), GOOD_SYSTEM())).toMatch(/also a member of tt_system/);
    const none = await mkRole('none', 'login');
    expect(await rejection(urlFor(none), GOOD_SYSTEM())).toMatch(/not a member of tt_app/);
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
      const name = await mkRole(label, 'login', ['tt_app']);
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
    const target = await mkRole('switch', 'nologin', ['tt_app']);
    const login = await mkRole('switcher', 'login', ['tt_app', target]);
    const message = await rejection(
      `${urlFor(login)}?options=-c%20role%3D${target}`,
      GOOD_SYSTEM(),
    );
    expect(message).toMatch(/not the session user/);
  });

  it('rejects URLs that override user, password or host, or name no user, before connecting', async () => {
    const good = urlFor(roleName('ok'));
    for (const [url, expected] of [
      [`${good}?user=${t.name}`, /DATABASE_URL must not override user/],
      [`${good}?password=x`, /must not override password/],
      [`${good}?host=127.0.0.2`, /must not override host/],
      ['postgres://127.0.0.1:5432/x', /DATABASE_URL must name a database user/],
      ['postgres://:pw@127.0.0.1:5432/x', /DATABASE_URL must name a database user/],
    ] as const) {
      expect(await rejection(url, GOOD_SYSTEM()), url.replace(/pw/, '***')).toMatch(expected);
    }
    expect(await rejection(good, `${GOOD_SYSTEM()}?user=postgres`)).toMatch(
      /DATABASE_URL_SYSTEM must not override user/,
    );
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
      createDatabase({
        DATABASE_URL: urlFor(roleName('ok')).replace('pw', 'wrong-password'),
        DATABASE_URL_SYSTEM: GOOD_SYSTEM(),
      }),
    ).rejects.toMatchObject({ code: '28P01' });
  });
});
