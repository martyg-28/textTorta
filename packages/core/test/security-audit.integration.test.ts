import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashInviteToken, inviteMember, type Database } from '../src';
import type { TenancyTestDatabase } from '../src/testing';
import {
  asActor,
  inTx,
  inTxAs,
  makeTeam,
  newTenancyDb,
  tryQuery,
  withClient,
  type Team,
} from './helpers';

/**
 * Release security audit (phase 3), database layer: what a compromised or buggy application role (a tt_app
 * login running hand-written SQL) can reach in ANOTHER agency. Every test asserts the secure behaviour.
 */

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;
let a: Team;
let b: Team;
let bInviteId: string;
let bInviteToken: string;

beforeAll(async () => {
  ({ t, db } = await newTenancyDb(dbs));
  a = await makeTeam(db, t.ownerUrl, 'sec-db-a');
  b = await makeTeam(db, t.ownerUrl, 'sec-db-b');
  const created = await inviteMember(db, asActor(b.owner.userId, b.agencyId), {
    email: 'sec.db.invitee@example.com',
    role: 'admin',
  });
  bInviteId = created.inviteId;
  bInviteToken = created.token;
  // Planner statistics exist for every table, as on a database that has been running for a while.
  await withClient(t.ownerUrl, (c) => c.query('analyze'));
});

afterAll(async () => {
  await db.close();
  await Promise.all(dbs.map((d) => d.drop()));
});

const TENANT_TABLES = ['agencies', 'memberships', 'invites', 'audit_log', 'users'] as const;

describe('tt_app acting for agency A with ids that belong to agency B', () => {
  it.each(['owner', 'admin', 'agent'] as const)(
    'as the %s of A, the write functions cannot reach an invite or a member of B',
    async (role) => {
      const actor = a[role].userId;
      await inTxAs(t.appUrl, a.agencyId, actor, async (c) => {
        const revoke = await tryQuery(c, 'select app_revoke_invite($1) as revoked', [bInviteId]);
        if (role === 'agent') expect(revoke).toMatchObject({ ok: false, message: 'forbidden' });
        else expect(revoke).toMatchObject({ ok: true, rows: [{ revoked: false }] });
        for (const [sql, values] of [
          ['select app_change_member_role($1, $2)', [b.agent.userId, 'owner']],
          ['select app_change_member_role($1, $2)', [b.agent.userId, 'admin']],
          ['select app_remove_member($1)', [b.agent.userId]],
          ['select app_remove_member($1)', [b.owner.userId]],
        ] as const) {
          const r = await tryQuery(c, sql, [...values]);
          expect(r, sql).toMatchObject({
            ok: false,
            code: 'TT001',
            message: role === 'agent' ? 'forbidden' : 'not_found',
          });
        }
      });
      const state = await withClient(t.ownerUrl, async (c) => ({
        invite: (
          await c.query<{ revoked_at: Date | null }>(
            'select revoked_at from invites where id = $1',
            [bInviteId],
          )
        ).rows[0]?.revoked_at,
        members: (
          await c.query<{ role: string; status: string }>(
            'select role, status from memberships where agency_id = $1 order by role',
            [b.agencyId],
          )
        ).rows.map((r) => `${r.role}/${r.status}`),
        audit: (
          await c.query('select 1 from audit_log where agency_id = $1 and actor_user_id = $2', [
            b.agencyId,
            actor,
          ])
        ).rowCount,
      }));
      expect(state).toEqual({
        invite: null,
        members: ['admin/active', 'agent/active', 'owner/active'],
        audit: 0,
      });
    },
  );

  it.each(['owner', 'admin', 'agent'] as const)(
    'with the agency setting pointed at B but the %s of A as the user, nothing of B is readable or writable',
    async (role) => {
      await inTxAs(t.appUrl, b.agencyId, a[role].userId, async (c) => {
        for (const table of TENANT_TABLES) {
          // users, invites and agencies are readable column by column only.
          const columns = ['memberships', 'audit_log'].includes(table) ? '*' : 'id';
          const r = await tryQuery(c, `select ${columns} from ${table}`);
          expect(r, table).toMatchObject({ ok: true, rowCount: 0 });
        }
        for (const [sql, values] of [
          ['select app_rename_agency($1)', ['Taken Over']],
          ['select app_remove_member($1)', [b.owner.userId]],
          ['select app_change_member_role($1, $2)', [a[role].userId, 'owner']],
          ['select app_revoke_invite($1)', [bInviteId]],
          [
            'select * from app_invite_member($1, $2, $3, 7)',
            ['sec.db.attacker@example.com', 'owner', randomBytes(32)],
          ],
          ["select app_audit_append('x.y', '{}'::jsonb)", []],
        ] as const) {
          expect(await tryQuery(c, sql, [...values]), sql).toMatchObject({
            ok: false,
            code: 'TT001',
            message: 'forbidden',
          });
        }
      });
      const name = await withClient(t.ownerUrl, (c) =>
        c.query<{ name: string }>('select name from agencies where id = $1', [b.agencyId]),
      );
      expect(name.rows[0]?.name).toBe('Agency sec-db-b');
    },
  );
});

describe('tt_app cannot learn or use what identifies another tenant', () => {
  it('never reads the columns that hold credentials or cross-tenant facts, in any context', async () => {
    for (const [agencyId, userId] of [
      [a.agencyId, a.owner.userId],
      [b.agencyId, b.owner.userId],
    ] as const) {
      await inTxAs(t.appUrl, agencyId, userId, async (c) => {
        for (const sql of [
          'select token_hash from invites',
          'select * from invites',
          'select auth_subject from users',
          'select sessions_valid_after from users',
          'select * from users',
          'select created_by from agencies',
          'select * from agencies',
          'select * from schema_migrations',
        ]) {
          expect(await tryQuery(c, sql), sql).toMatchObject({ ok: false, code: '42501' });
        }
      });
    }
  });

  it('planner statistics and catalogs give away no agency id, user id, email or token hash', async () => {
    const secrets = [
      b.agencyId,
      b.owner.userId,
      b.agent.userId,
      b.owner.email,
      bInviteId,
      'sec.db.invitee@example.com',
      hashInviteToken(bInviteToken).toString('hex'),
    ];
    await inTxAs(t.appUrl, a.agencyId, a.agent.userId, async (c) => {
      const stats = await tryQuery(
        c,
        `select tablename, attname, most_common_vals::text as mcv, histogram_bounds::text as hist
           from pg_stats where schemaname = 'public'`,
      );
      expect(stats.ok).toBe(true);
      const visible = JSON.stringify(stats.ok ? stats.rows : []);
      for (const secret of secrets) expect(visible).not.toContain(secret);
      // Row-level security hides the statistics of every protected table outright.
      const tables = new Set(
        (stats.ok ? (stats.rows as { tablename: string }[]) : []).map((r) => r.tablename),
      );
      for (const table of TENANT_TABLES) expect(tables.has(table), table).toBe(false);
      expect(await tryQuery(c, 'select * from pg_statistic')).toMatchObject({
        ok: false,
        code: '42501',
      });
      expect(await tryQuery(c, 'select rolpassword from pg_authid')).toMatchObject({
        ok: false,
        code: '42501',
      });
    });
  });

  it('cannot execute any internal helper, trigger function or system function', async () => {
    const functions = await withClient(t.ownerUrl, (c) =>
      c.query<{ name: string; args: string; allowed: boolean }>(
        `select p.proname as name, pg_get_function_identity_arguments(p.oid) as args,
                has_function_privilege('tt_app', p.oid, 'EXECUTE') as allowed
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public'
            and (p.proname like 'internal\\_%' or p.proname like 'system\\_%'
                 or p.prorettype = 'trigger'::regtype)`,
      ),
    );
    expect(functions.rows.length).toBeGreaterThan(12);
    const allowed = functions.rows.filter((f) => f.allowed).map((f) => f.name);
    // The one helper the row-level-security policies themselves call; it takes no arguments.
    expect(allowed).toEqual(['internal_actor_access']);
    await inTxAs(t.appUrl, a.agencyId, a.owner.userId, async (c) => {
      for (const [sql, values] of [
        ['select internal_lock_agency($1)', [b.agencyId]],
        ['select internal_actor_role($1, $2)', [b.agencyId, b.owner.userId]],
        ['select internal_authorize_manager($1, $2)', [b.agencyId, b.owner.userId]],
        ["select internal_quota('agencies_per_user')", []],
        ['select * from system_list_memberships($1)', [b.owner.userId]],
        ['select * from system_get_user($1)', [b.owner.userId]],
        ['select system_revoke_sessions($1)', [b.owner.userId]],
        ['select * from system_lookup_invite($1)', [hashInviteToken(bInviteToken)]],
        [
          'select * from system_accept_invite($1, $2)',
          [hashInviteToken(bInviteToken), a.owner.userId],
        ],
        ['select system_create_agency($1, $2, $3)', [a.owner.userId, 'X', 'sec-db-x']],
        ["select * from system_upsert_user('iss', 'sub', 'x@example.com', true)", []],
      ] as const) {
        expect(await tryQuery(c, sql, [...values]), sql).toMatchObject({
          ok: false,
          code: '42501',
        });
      }
    });
  });

  it('cannot forge the tenant context from inside a definer function’s search path or a temporary object', async () => {
    await inTxAs(t.appUrl, a.agencyId, a.admin.userId, async (c) => {
      for (const sql of [
        'create temporary table memberships (agency_id uuid, user_id uuid, role text, status text)',
        'create schema attacker',
        'create table public.attacker (x int)',
        "create function public.normalize_name(text) returns text language sql as 'select $1'",
        "create function pg_temp.internal_actor_role(uuid, uuid) returns text language sql as $$ select 'owner' $$",
        'alter function public.app_rename_agency(text) set search_path = pg_temp',
        'alter function public.app_rename_agency(text) security invoker',
        'alter table memberships disable row level security',
        'create policy p on memberships for all to tt_app using (true)',
        'set role tt_system',
        'set session authorization tt_owner',
      ]) {
        const r = await tryQuery(c, sql);
        expect(r.ok, sql).toBe(false);
      }
      // A hostile session search_path changes nothing for the definer functions (theirs is pinned).
      await c.query("select set_config('search_path', 'pg_temp, attacker, public', true)");
      const promote = await tryQuery(c, 'select app_change_member_role($1, $2)', [
        a.admin.userId,
        'owner',
      ]);
      expect(promote).toMatchObject({ ok: false, code: 'TT001', message: 'forbidden' });
    });
  });

  it('the no-actor (system) context is read-only and still bound to one agency', async () => {
    await inTx(t.appUrl, b.agencyId, async (c) => {
      // Without the explicit marker an empty user sees nothing at all.
      expect(await tryQuery(c, 'select agency_id from memberships')).toMatchObject({
        ok: true,
        rowCount: 0,
      });
      await c.query("select set_config('app.actor_kind', 'system', true)");
      const rows = await tryQuery(c, 'select distinct agency_id from memberships');
      expect(rows).toMatchObject({ ok: true, rows: [{ agency_id: b.agencyId }] });
      for (const [sql, values] of [
        ['select app_rename_agency($1)', ['Taken Over']],
        ['select app_remove_member($1)', [b.agent.userId]],
        ['select app_change_member_role($1, $2)', [b.agent.userId, 'owner']],
        ['select app_revoke_invite($1)', [bInviteId]],
        ["select app_audit_append('x.y', '{}'::jsonb)", []],
      ] as const) {
        expect(await tryQuery(c, sql, [...values]), sql).toMatchObject({
          ok: false,
          code: 'TT001',
          message: 'forbidden',
        });
      }
      // A user id set next to the marker does not turn the system context into that user.
      await c.query("select set_config('app.user_id', $1, true)", [b.owner.userId]);
      expect(await tryQuery(c, 'select app_rename_agency($1)', ['Taken Over'])).toMatchObject({
        ok: false,
        message: 'forbidden',
      });
    });
  });
});
