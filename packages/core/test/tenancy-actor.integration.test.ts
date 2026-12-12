import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, inviteMember, removeMember, type Database } from '../src';
import {
  cleanupTestResources,
  createTenancyTestDatabase,
  findRlsProblems,
  type TenancyTestDatabase,
} from '../src/testing';
import {
  makeTeam,
  makeUser,
  addMember,
  newTenancyDb,
  tryQuery,
  withClient,
  type Team,
} from './helpers';

/** The tables a tenant policy protects, with the column that holds the agency. */
const TENANT_TABLES = [
  ['agencies', 'id'],
  ['memberships', 'agency_id'],
  ['invites', 'agency_id'],
  ['audit_log', 'agency_id'],
] as const;

interface Ctx {
  agency?: string;
  user?: string;
  kind?: string;
}

/**
 * Hand-written SQL as tt_app: a fresh connection, the three context settings set by the test itself
 * (not by withTenant), inside a transaction that is always rolled back.
 */
async function asContext<T>(url: string, ctx: Ctx, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  return withClient(url, async (c) => {
    await c.query('begin');
    try {
      for (const [name, value] of [
        ['app.agency_id', ctx.agency],
        ['app.user_id', ctx.user],
        ['app.actor_kind', ctx.kind],
      ] as const) {
        if (value !== undefined) await c.query('select set_config($1, $2, true)', [name, value]);
      }
      return await fn(c);
    } finally {
      await c.query('rollback').catch(() => undefined);
    }
  });
}

/** Row counts of every tenant table plus users, as seen with `ctx`. */
async function visible(url: string, ctx: Ctx): Promise<Record<string, number>> {
  return asContext(url, ctx, async (c) => {
    const out: Record<string, number> = {};
    for (const [table] of TENANT_TABLES) {
      out[table] = (await c.query(`select 1 from ${table}`)).rowCount ?? -1;
    }
    out.users = (await c.query('select 1 from users')).rowCount ?? -1;
    return out;
  });
}

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;
let A: Team;
let B: Team;
/** Was an agent of A, removed through the real service path. */
let removed: { userId: string; email: string };

beforeAll(async () => {
  ({ t, db } = await newTenancyDb(dbs));
  A = await makeTeam(db, t.ownerUrl, 'act-a');
  B = await makeTeam(db, t.ownerUrl, 'act-b');
  await inviteMember(
    db,
    { userId: A.owner.userId, agencyId: A.agencyId },
    { email: 'pending-a@example.com', role: 'agent' },
  );
  await inviteMember(
    db,
    { userId: B.owner.userId, agencyId: B.agencyId },
    { email: 'pending-b@example.com', role: 'agent' },
  );
  removed = await makeUser(db, 'gone');
  await addMember(t.ownerUrl, A.agencyId, removed.userId, 'agent');
  await removeMember(
    db,
    { userId: A.owner.userId, agencyId: A.agencyId },
    { targetUserId: removed.userId },
  );
});

afterAll(async () => {
  await db.close();
  await cleanupTestResources(dbs, []);
});

const ZERO = { agencies: 0, memberships: 0, invites: 0, audit_log: 0, users: 0 };

describe('F3: row-level security verifies the actor, not only the agency id', () => {
  it('control: an active member of A reads every tenant table and users in A', async () => {
    for (const user of [A.owner.userId, A.admin.userId, A.agent.userId]) {
      const seen = await visible(t.appUrl, { agency: A.agencyId, user, kind: 'user' });
      expect(seen.agencies, user).toBe(1);
      expect(seen.memberships, user).toBeGreaterThanOrEqual(3);
      expect(seen.invites, user).toBeGreaterThanOrEqual(1);
      expect(seen.audit_log, user).toBeGreaterThanOrEqual(1);
      expect(seen.users, user).toBeGreaterThanOrEqual(3);
    }
  });

  it('a removed member of A reads zero rows from every tenant table and users', async () => {
    const seen = await visible(t.appUrl, {
      agency: A.agencyId,
      user: removed.userId,
      kind: 'user',
    });
    expect(seen).toEqual(ZERO);
  });

  it('a user of agency B with agency A context reads zero rows', async () => {
    for (const user of [B.owner.userId, B.admin.userId, B.agent.userId]) {
      expect(await visible(t.appUrl, { agency: A.agencyId, user, kind: 'user' }), user).toEqual(
        ZERO,
      );
    }
  });

  it('an empty user id WITHOUT the system marker reads zero rows (also an unset one, or a wrong marker)', async () => {
    expect(await visible(t.appUrl, { agency: A.agencyId, user: '' })).toEqual(ZERO);
    expect(await visible(t.appUrl, { agency: A.agencyId })).toEqual(ZERO);
    expect(await visible(t.appUrl, { agency: A.agencyId, user: '', kind: 'user' })).toEqual(ZERO);
    expect(await visible(t.appUrl, { agency: A.agencyId, user: '', kind: 'System' })).toEqual(ZERO);
    expect(await visible(t.appUrl, { agency: A.agencyId, user: '', kind: '' })).toEqual(ZERO);
  });

  it('an unknown user id, and a real user with no agency context, read zero rows', async () => {
    const stranger = '00000000-0000-4000-8000-000000000042';
    expect(await visible(t.appUrl, { agency: A.agencyId, user: stranger, kind: 'user' })).toEqual(
      ZERO,
    );
    expect(await visible(t.appUrl, { user: A.owner.userId, kind: 'user' })).toEqual(ZERO);
  });

  it('the system marker reads the agency, but only that agency', async () => {
    const seen = await visible(t.appUrl, { agency: A.agencyId, user: '', kind: 'system' });
    expect(seen.agencies).toBe(1);
    expect(seen.memberships).toBeGreaterThanOrEqual(3);
    expect(seen.invites).toBeGreaterThanOrEqual(1);
    expect(seen.audit_log).toBeGreaterThanOrEqual(1);
    expect(seen.users).toBeGreaterThanOrEqual(3);
    const ids = await asContext(
      t.appUrl,
      { agency: A.agencyId, user: '', kind: 'system' },
      async (c) => (await c.query<{ id: string }>('select id from agencies')).rows,
    );
    expect(ids).toEqual([{ id: A.agencyId }]);
    // A system marker together with a user id is not the no-actor variant: the user must be a member.
    expect(
      await visible(t.appUrl, { agency: A.agencyId, user: B.owner.userId, kind: 'system' }),
    ).toEqual(ZERO);
  });

  it('the policy helper answers member, system or NULL from the settings alone', async () => {
    const access = (ctx: Ctx): Promise<string | null> =>
      asContext(
        t.appUrl,
        ctx,
        async (c) =>
          (await c.query<{ a: string | null }>('select internal_actor_access() as a')).rows[0]?.a ??
          null,
      );
    expect(await access({ agency: A.agencyId, user: A.agent.userId })).toBe('member');
    expect(await access({ agency: A.agencyId, user: removed.userId })).toBeNull();
    expect(await access({ agency: A.agencyId, user: B.owner.userId })).toBeNull();
    expect(await access({ agency: A.agencyId, user: '' })).toBeNull();
    expect(await access({ agency: A.agencyId, user: '', kind: 'system' })).toBe('system');
    expect(await access({ user: '', kind: 'system' })).toBeNull();
    expect(await access({})).toBeNull();
  });

  it('the actor check is evaluated once per query (an uncorrelated sub-select), not once per row', async () => {
    const plan = await asContext(
      t.appUrl,
      { agency: A.agencyId, user: A.owner.userId, kind: 'user' },
      async (c) =>
        (await c.query<{ 'QUERY PLAN': string }>('explain select * from audit_log')).rows
          .map((r) => r['QUERY PLAN'])
          .join('\n'),
    );
    expect(plan).toMatch(/InitPlan/);
  });

  describe('writes: the system actor can read but cannot write (policies, with write grants added on purpose)', () => {
    let wdb: TenancyTestDatabase;
    let team: Team;
    beforeAll(async () => {
      wdb = await createTenancyTestDatabase();
      dbs.push(wdb);
      const d = await createDatabase(
        { DATABASE_URL: wdb.appUrl, DATABASE_URL_SYSTEM: wdb.systemUrl },
        { max: 2 },
      );
      try {
        team = await makeTeam(d, wdb.ownerUrl, 'act-w');
      } finally {
        await d.close();
      }
      await withClient(wdb.ownerUrl, (c) =>
        c.query(
          'grant insert, update, delete on agencies, memberships, invites, audit_log to tt_app',
        ),
      );
    });

    const insertAudit =
      "insert into audit_log (agency_id, actor_user_id, action) values ($1, $2, 'test.write') returning id";

    it('control: an active member passes the WITH CHECK', async () => {
      const r = await asContext(
        wdb.appUrl,
        { agency: team.agencyId, user: team.agent.userId, kind: 'user' },
        (c) => tryQuery(c, insertAudit, [team.agencyId, team.agent.userId]),
      );
      expect(r).toMatchObject({ ok: true, rowCount: 1 });
    });

    it('the system marker cannot insert, update or delete: row-level security, not only privileges', async () => {
      await asContext(
        wdb.appUrl,
        { agency: team.agencyId, user: '', kind: 'system' },
        async (c) => {
          const ins = await tryQuery(c, insertAudit, [team.agencyId, null]);
          expect(ins).toMatchObject({ ok: false, code: '42501' });
          if (!ins.ok) expect(ins.message).toMatch(/row-level security/);
          // Rows the system actor may read are not rows it may change: nothing is updated or deleted.
          for (const sql of [
            'update memberships set updated_at = now()',
            'update agencies set name = name',
            'update invites set revoked_at = now()',
            'update audit_log set detail = detail',
            'delete from memberships',
            'delete from invites',
            'delete from audit_log',
            'delete from agencies',
          ]) {
            const r = await tryQuery(c, sql);
            expect(r, sql).toMatchObject({ ok: true, rowCount: 0 });
          }
          expect((await c.query('select 1 from memberships')).rowCount).toBeGreaterThan(0);
        },
      );
    });

    it('a removed member and a member of another agency cannot write either', async () => {
      for (const user of [removed.userId, B.owner.userId]) {
        const r = await asContext(wdb.appUrl, { agency: team.agencyId, user, kind: 'user' }, (c) =>
          tryQuery(c, insertAudit, [team.agencyId, user]),
        );
        expect(r, user).toMatchObject({ ok: false, code: '42501' });
      }
    });

    it('without those grants the system actor is refused by privilege (the shipped state)', async () => {
      const r = await asContext(t.appUrl, { agency: A.agencyId, user: '', kind: 'system' }, (c) =>
        tryQuery(c, insertAudit, [A.agencyId, null]),
      );
      expect(r).toMatchObject({ ok: false, code: '42501' });
      if (!r.ok) expect(r.message).toMatch(/permission denied/);
    });
  });

  describe('the catalog check pins the actor condition', () => {
    it('a tenant policy that checks only app.agency_id (the old predicate) is reported', async () => {
      const scratch = await createTenancyTestDatabase();
      dbs.push(scratch);
      const KEYED = `agency_id = nullif(current_setting('app.agency_id', true), '')::uuid`;
      const found = await withClient(scratch.ownerUrl, async (c) => {
        await c.query('begin');
        try {
          await c.query('create table old_style (id int, agency_id uuid not null)');
          await c.query('grant select on old_style to tt_app');
          await c.query('alter table old_style enable row level security');
          await c.query('alter table old_style force row level security');
          await c.query(
            `create policy p on old_style for all to tt_app using (${KEYED}) with check (${KEYED})`,
          );
          await c.query('create table half_style (id int, agency_id uuid not null)');
          await c.query('grant select on half_style to tt_app');
          await c.query('alter table half_style enable row level security');
          await c.query('alter table half_style force row level security');
          const MEMBER = `${KEYED} and (select internal_actor_access()) = 'member'`;
          const SYSTEM = `${KEYED} and (select internal_actor_access()) = 'system'`;
          await c.query(
            `create policy p on half_style for all to tt_app using (${MEMBER}) with check (${MEMBER})`,
          );
          // The system actor admitted through a FOR ALL policy would be able to write.
          await c.query(
            `create policy r on half_style for all to tt_app using (${SYSTEM}) with check (${SYSTEM})`,
          );
          return await findRlsProblems(c);
        } finally {
          await c.query('rollback');
        }
      });
      const byObject = Object.fromEntries(found.map((f) => [f.object, f.problems.join(' | ')]));
      expect(Object.keys(byObject).sort()).toEqual(['table half_style', 'table old_style']);
      expect(byObject['table old_style']).toMatch(/USING is not the expected tenant predicate/);
      expect(byObject['table half_style']).toMatch(
        /WITH CHECK is not the expected tenant predicate/,
      );
    });
  });
});
