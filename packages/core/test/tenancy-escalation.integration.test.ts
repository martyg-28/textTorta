import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  changeRole,
  inviteMember,
  removeMember,
  renameAgency,
  hashInviteToken,
  invites,
  acceptInvite,
  type Database,
  type DomainErrorCode,
} from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import {
  inTx,
  makeTeam,
  makeUser,
  newTenancyDb,
  tryQuery,
  withClient,
  type Team,
  code,
} from './helpers';

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;

beforeAll(async () => {
  ({ t, db } = await newTenancyDb(dbs));
});

afterAll(async () => {
  await db.close();
  await cleanupTestResources(dbs, []);
});

const hash = (): Buffer => randomBytes(32);
const email = (label: string): string => `${label}-${randomBytes(4).toString('hex')}@example.com`;

/** Run `sql` as the tt_app login in `agencyId` acting as `userId`; the transaction is rolled back. */
async function asApp(
  agencyId: string,
  userId: string,
  sql: string,
  values: unknown[] = [],
): Promise<Awaited<ReturnType<typeof tryQuery>>> {
  return inTx(t.appUrl, agencyId, (c) => tryQuery(c, sql, values), userId);
}

const FORBIDDEN = { ok: false, code: 'TT001', message: 'forbidden' };
const roleOf = async (agencyId: string, userId: string): Promise<string | undefined> =>
  (
    await withClient(t.ownerUrl, (c) =>
      c.query<{ role: string; status: string }>(
        'select role, status from memberships where agency_id = $1 and user_id = $2',
        [agencyId, userId],
      ),
    )
  ).rows.map((r) => `${r.role}/${r.status}`)[0];

const inviteStatus = async (token: string): Promise<string | undefined> =>
  (await db.system.lookupInvite(hashInviteToken(token)))?.status;

describe('D1: tt_app cannot escalate from hand-written SQL', () => {
  describe('as an agent', () => {
    it('cannot write memberships, invites, agencies or audit_log directly (42501, no existence oracle)', async () => {
      const x = await makeTeam(db, t.ownerUrl);
      const stranger = '00000000-0000-4000-8000-0000000000aa';
      for (const [sql, values] of [
        ["update memberships set role = 'owner' where user_id = $1", [x.agent.userId]],
        ["update memberships set status = 'active' where user_id = $1", [x.agent.userId]],
        ['update memberships set updated_at = now()', []],
        [
          `insert into invites (agency_id, email, role, token_hash, expires_at, invited_by)
           values ($1, 'o@example.com', 'owner', $2, now() + interval '1 day', $3)`,
          [x.agencyId, hash(), x.agent.userId],
        ],
        // invited_by / actor_user_id naming a user that exists nowhere must not produce an FK error.
        [
          `insert into invites (agency_id, email, role, token_hash, expires_at, invited_by)
           values ($1, 'o@example.com', 'agent', $2, now() + interval '1 day', $3)`,
          [x.agencyId, hash(), stranger],
        ],
        [
          "insert into audit_log (agency_id, actor_user_id, action) values ($1, $2, 'member.role_changed')",
          [x.agencyId, x.owner.userId],
        ],
        [
          "insert into audit_log (agency_id, actor_user_id, action) values ($1, $2, 'x.y')",
          [x.agencyId, stranger],
        ],
        ['update invites set revoked_at = now()', []],
        ["update agencies set name = 'mine'", []],
      ] as const) {
        const r = await asApp(x.agencyId, x.agent.userId, sql, [...values]);
        expect(r, sql).toMatchObject({ ok: false, code: '42501' });
      }
      expect(await roleOf(x.agencyId, x.agent.userId)).toBe('agent/active');
    });

    it('cannot change any role (own or others), invite, remove, rename or revoke through the functions', async () => {
      const x = await makeTeam(db, t.ownerUrl);
      const own = x.agent.userId;
      for (const [sql, values] of [
        ['select app_change_member_role($1, $2)', [own, 'owner']],
        ['select app_change_member_role($1, $2)', [own, 'admin']],
        ['select app_change_member_role($1, $2)', [x.admin.userId, 'agent']],
        ['select app_remove_member($1)', [x.admin.userId]],
        ['select app_remove_member($1)', [own]],
        ['select * from app_invite_member($1, $2, $3, 7)', [email('a'), 'agent', hash()]],
        ['select * from app_invite_member($1, $2, $3, 7)', [email('a'), 'owner', hash()]],
        ['select app_rename_agency($1)', ['Pwned']],
        ['select app_revoke_invite($1)', ['00000000-0000-4000-8000-0000000000bb']],
      ] as const) {
        expect(await asApp(x.agencyId, own, sql, [...values]), sql).toMatchObject(FORBIDDEN);
      }
      expect(await roleOf(x.agencyId, own)).toBe('agent/active');
    });

    it('may append audit rows for itself, but only as itself and never with a reserved action', async () => {
      const x = await makeTeam(db, t.ownerUrl);
      await inTx(
        t.appUrl,
        x.agencyId,
        async (c) => {
          const ok = await tryQuery(c, "select app_audit_append('note.added', $1::jsonb)", [
            JSON.stringify({ n: 1 }),
          ]);
          expect(ok.ok).toBe(true);
          const rows = await c.query<{ actor_user_id: string; action: string }>(
            "select actor_user_id, action from audit_log where action = 'note.added'",
          );
          expect(rows.rows).toEqual([{ actor_user_id: x.agent.userId, action: 'note.added' }]);
          for (const action of [
            'member.role_changed',
            'invite.created',
            'agency.created',
            'system.x',
            'auth.login',
          ]) {
            expect(
              await tryQuery(c, 'select app_audit_append($1)', [action]),
              action,
            ).toMatchObject({
              ok: false,
              code: 'TT001',
              message: 'reserved_audit_action',
            });
          }
          for (const bad of ['', 'nodot', 'Upper.case', 'a.b c', 'x'.repeat(101) + '.y']) {
            expect(await tryQuery(c, 'select app_audit_append($1)', [bad]), bad).toMatchObject({
              ok: false,
              message: 'invalid_input',
            });
          }
          expect(await tryQuery(c, "select app_audit_append('a.b', '[1]'::jsonb)")).toMatchObject({
            ok: false,
            message: 'invalid_input',
          });
        },
        x.agent.userId,
      );
    });

    it('no function accepts an agency or an actor as an argument', async () => {
      const rows = await withClient(t.appUrl, (c) =>
        c.query<{ proname: string; args: string }>(
          `select p.proname, pg_get_function_arguments(p.oid) as args
             from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname like 'app\\_%' order by 1`,
        ),
      );
      expect(rows.rowCount).toBe(18);
      // The only uuid arguments name a target member, invite, number, conversation or contact of the current agency;
      // nothing names an agency or an actor.
      expect(rows.rows.map((r) => r.args)).toEqual([
        "p_action text, p_detail jsonb DEFAULT '{}'::jsonb",
        'p_target_user_id uuid, p_role text',
        'p_phone text, p_first_name text, p_last_name text, p_email text, p_company text, p_region text, p_source text',
        'p_contact_id uuid',
        'p_q text, p_after jsonb, p_limit integer',
        'p_contact_id uuid, p_changes jsonb',
        'p_conversation_id uuid, p_assignee_user_id uuid',
        'p_conversation_id uuid',
        'p_email text, p_role text, p_token_hash bytea, p_ttl_days integer',
        'p_conversation_id uuid, p_body text, p_live boolean, p_provider text',
        'p_help_text text',
        'p_number_id uuid, p_status text, p_provider_ref text',
        'p_e164 text, p_provider text',
        'p_target_user_id uuid',
        'p_name text',
        'p_invite_id uuid',
        'p_phone text',
        'p_phone text',
      ]);
    });
  });

  describe('as an admin', () => {
    it('cannot create owner invites, promote anyone to owner, or touch an owner (hand-written SQL)', async () => {
      const x = await makeTeam(db, t.ownerUrl);
      const me = x.admin.userId;
      for (const [sql, values] of [
        ['select * from app_invite_member($1, $2, $3, 7)', [email('o'), 'owner', hash()]],
        ['select app_change_member_role($1, $2)', [x.agent.userId, 'owner']],
        ['select app_change_member_role($1, $2)', [me, 'owner']],
        ['select app_change_member_role($1, $2)', [x.owner.userId, 'agent']],
        ['select app_change_member_role($1, $2)', [x.owner.userId, 'admin']],
        ['select app_remove_member($1)', [x.owner.userId]],
        // Nobody changes their own role, even to the same or a lower one.
        ['select app_change_member_role($1, $2)', [me, 'agent']],
        ['select app_change_member_role($1, $2)', [me, 'admin']],
      ] as const) {
        expect(await asApp(x.agencyId, me, sql, [...values]), sql).toMatchObject(FORBIDDEN);
      }
      expect(await roleOf(x.agencyId, me)).toBe('admin/active');
      expect(await roleOf(x.agencyId, x.owner.userId)).toBe('owner/active');
      expect(await roleOf(x.agencyId, x.agent.userId)).toBe('agent/active');
    });

    it('can invite agents and admins, change agents, rename and remove agents; each is audited as the admin', async () => {
      const x = await makeTeam(db, t.ownerUrl);
      await inTx(
        t.appUrl,
        x.agencyId,
        async (c) => {
          for (const [sql, values] of [
            ['select * from app_invite_member($1, $2, $3, 7)', [email('a'), 'agent', hash()]],
            ['select * from app_invite_member($1, $2, $3, 7)', [email('b'), 'admin', hash()]],
            ['select app_change_member_role($1, $2)', [x.agent.userId, 'admin']],
            ['select app_rename_agency($1)', ['Renamed']],
            ['select app_remove_member($1)', [x.agent.userId]],
          ] as const) {
            expect(await tryQuery(c, sql, [...values]), sql).toMatchObject({ ok: true });
          }
          const rows = await c.query<{ actor_user_id: string; action: string }>(
            "select actor_user_id, action from audit_log where action <> 'agency.created' order by id",
          );
          expect(rows.rows.map((r) => r.action)).toEqual([
            'invite.created',
            'invite.created',
            'member.role_changed',
            'agency.renamed',
            'member.removed',
          ]);
          for (const r of rows.rows) expect(r.actor_user_id).toBe(x.admin.userId);
        },
        x.admin.userId,
      );
    });
  });

  describe('as an owner', () => {
    it('can create owner invites, promote and demote, and the audit actor is the owner', async () => {
      const x = await makeTeam(db, t.ownerUrl);
      await inTx(
        t.appUrl,
        x.agencyId,
        async (c) => {
          for (const [sql, values] of [
            ['select * from app_invite_member($1, $2, $3, 7)', [email('o'), 'owner', hash()]],
            ['select app_change_member_role($1, $2)', [x.admin.userId, 'owner']],
            ['select app_change_member_role($1, $2)', [x.admin.userId, 'admin']],
          ] as const) {
            expect(await tryQuery(c, sql, [...values]), sql).toMatchObject({ ok: true });
          }
          const rows = await c.query<{ actor_user_id: string }>(
            "select distinct actor_user_id from audit_log where action <> 'agency.created'",
          );
          expect(rows.rows).toEqual([{ actor_user_id: x.owner.userId }]);
        },
        x.owner.userId,
      );
    });
  });

  describe('removed members and outsiders', () => {
    it('a removed member can do nothing at all', async () => {
      const x = await makeTeam(db, t.ownerUrl);
      await removeMember(
        db,
        { userId: x.owner.userId, agencyId: x.agencyId },
        { targetUserId: x.admin.userId },
      );
      for (const [sql, values] of [
        ['select * from app_invite_member($1, $2, $3, 7)', [email('a'), 'agent', hash()]],
        ['select app_change_member_role($1, $2)', [x.agent.userId, 'admin']],
        ['select app_remove_member($1)', [x.agent.userId]],
        ['select app_rename_agency($1)', ['x']],
        ['select app_audit_append($1)', ['note.added']],
        ['select app_revoke_invite($1)', ['00000000-0000-4000-8000-0000000000bb']],
      ] as const) {
        expect(await asApp(x.agencyId, x.admin.userId, sql, [...values]), sql).toMatchObject(
          FORBIDDEN,
        );
      }
    });

    it('a member of another agency can do nothing here and cannot name a member of this one', async () => {
      const x = await makeTeam(db, t.ownerUrl);
      const other = await makeTeam(db, t.ownerUrl);
      // other's owner in x's context.
      for (const [sql, values] of [
        ['select * from app_invite_member($1, $2, $3, 7)', [email('a'), 'agent', hash()]],
        ['select app_change_member_role($1, $2)', [x.agent.userId, 'admin']],
        ['select app_remove_member($1)', [x.agent.userId]],
        ['select app_rename_agency($1)', ['x']],
        ['select app_audit_append($1)', ['note.added']],
      ] as const) {
        expect(await asApp(x.agencyId, other.owner.userId, sql, [...values]), sql).toMatchObject(
          FORBIDDEN,
        );
      }
      // x's owner in x's context naming a member of the other agency: not found, same as a made-up id.
      for (const target of [other.agent.userId, '00000000-0000-4000-8000-0000000000cc']) {
        for (const sql of [
          'select app_remove_member($1)',
          "select app_change_member_role($1, 'admin')",
        ]) {
          expect(await asApp(x.agencyId, x.owner.userId, sql, [target]), sql).toMatchObject({
            ok: false,
            code: 'TT001',
            message: 'not_found',
          });
        }
      }
      expect(await roleOf(other.agencyId, other.agent.userId)).toBe('agent/active');
    });

    it('with no acting user, a malformed one or no agency, every write function refuses', async () => {
      const x = await makeTeam(db, t.ownerUrl);
      const calls: [string, unknown[]][] = [
        ['select * from app_invite_member($1, $2, $3, 7)', [email('a'), 'agent', hash()]],
        ['select app_change_member_role($1, $2)', [x.agent.userId, 'admin']],
        ['select app_remove_member($1)', [x.agent.userId]],
        ['select app_rename_agency($1)', ['x']],
        ['select app_audit_append($1)', ['note.added']],
      ];
      for (const [sql, values] of calls) {
        // withTenantNoActor sets an empty app.user_id and the explicit system marker.
        const noActor = await db.withTenantNoActor(x.agencyId, async (c) => {
          // The error is swallowed, so keep the transaction usable with a savepoint (without one the
          // database would answer COMMIT with ROLLBACK and withTenant now refuses that).
          await c.query('savepoint s');
          return c.query(sql, values).then(
            () => 'ok',
            async (e: unknown) => {
              await c.query('rollback to savepoint s');
              return e instanceof Error ? e.message : 'err';
            },
          );
        });
        expect(noActor, sql).toBe('forbidden');
        const malformed = await inTx(
          t.appUrl,
          x.agencyId,
          (c) => tryQuery(c, sql, values),
          'not-a-uuid',
        );
        expect(malformed, sql).toMatchObject(FORBIDDEN);
        const noAgency = await inTx(
          t.appUrl,
          null,
          (c) => tryQuery(c, sql, values),
          x.owner.userId,
        );
        expect(noAgency, sql).toMatchObject(FORBIDDEN);
      }
    });

    it('audit rows are visible to tt_app only inside their own agency, with the real actor', async () => {
      const x = await makeTeam(db, t.ownerUrl);
      const y = await makeTeam(db, t.ownerUrl);
      await inviteMember(
        db,
        { userId: x.owner.userId, agencyId: x.agencyId },
        { email: email('i'), role: 'agent' },
      );
      await inviteMember(
        db,
        { userId: y.owner.userId, agencyId: y.agencyId },
        { email: email('i'), role: 'agent' },
      );
      await inTx(
        t.appUrl,
        x.agencyId,
        async (c) => {
          const r = await c.query<{ agency_id: string; actor_user_id: string; action: string }>(
            'select agency_id, actor_user_id, action from audit_log order by id',
          );
          expect(r.rows.map((a) => a.action)).toEqual(['agency.created', 'invite.created']);
          for (const a of r.rows) {
            expect(a.agency_id).toBe(x.agencyId);
            expect(a.actor_user_id).toBe(x.owner.userId);
          }
          expect(
            (await c.query('select 1 from audit_log where agency_id = $1', [y.agencyId])).rowCount,
          ).toBe(0);
        },
        x.agent.userId,
      );
    });
  });
});

describe('D1: a demoted or removed admin cannot finish an operation that was already in flight', () => {
  /**
   * Hold the agency lock in an uncommitted transaction (as the owner, through tt_app) that demotes or
   * removes the admin, start the admin's service call (its TypeScript check still sees an admin), and
   * only then commit. The database must re-read the actor after the lock and refuse.
   */
  async function race(
    x: Team,
    holder: (c: import('pg').PoolClient) => Promise<unknown>,
    run: () => Promise<unknown>,
  ): Promise<DomainErrorCode | 'ok' | 'other'> {
    const c1 = await db.app.connect();
    try {
      await c1.query('begin');
      await c1.query(
        "select set_config('app.agency_id', $1, true), set_config('app.user_id', $2, true)",
        [x.agencyId, x.owner.userId],
      );
      await holder(c1);
      let settled = false;
      const pending = code(run()).finally(() => {
        settled = true;
      });
      await new Promise((r) => setTimeout(r, 400));
      expect(settled, 'the admin operation must wait for the agency lock').toBe(false);
      await c1.query('commit');
      return await pending;
    } finally {
      c1.release();
    }
  }

  it('changeRole by an admin demoted meanwhile is forbidden and changes nothing', async () => {
    const x = await makeTeam(db, t.ownerUrl);
    const result = await race(
      x,
      (c) => c.query('select app_change_member_role($1, $2)', [x.admin.userId, 'agent']),
      () =>
        changeRole(
          db,
          { userId: x.admin.userId, agencyId: x.agencyId },
          { targetUserId: x.agent.userId, role: 'admin' },
        ),
    );
    expect(result).toBe('forbidden');
    expect(await roleOf(x.agencyId, x.admin.userId)).toBe('agent/active');
    expect(await roleOf(x.agencyId, x.agent.userId)).toBe('agent/active');
  });

  it('inviteMember by an admin removed meanwhile is forbidden and creates no invite', async () => {
    const x = await makeTeam(db, t.ownerUrl);
    const result = await race(
      x,
      (c) => c.query('select app_remove_member($1)', [x.admin.userId]),
      () =>
        inviteMember(
          db,
          { userId: x.admin.userId, agencyId: x.agencyId },
          { email: email('late'), role: 'agent' },
        ),
    );
    expect(result).toBe('forbidden');
    const n = await withClient(t.ownerUrl, (c) =>
      c.query<{ n: number }>('select count(*)::int as n from invites where agency_id = $1', [
        x.agencyId,
      ]),
    );
    expect(n.rows[0]?.n).toBe(0);
  });

  it('removeMember by an admin demoted meanwhile is forbidden and removes nobody', async () => {
    const x = await makeTeam(db, t.ownerUrl);
    const result = await race(
      x,
      (c) => c.query('select app_change_member_role($1, $2)', [x.admin.userId, 'agent']),
      () =>
        removeMember(
          db,
          { userId: x.admin.userId, agencyId: x.agencyId },
          { targetUserId: x.agent.userId },
        ),
    );
    expect(result).toBe('forbidden');
    expect(await roleOf(x.agencyId, x.agent.userId)).toBe('agent/active');
  });
});

describe('D2: invite lifecycle', () => {
  const ownerActor = (x: Team) => ({ userId: x.owner.userId, agencyId: x.agencyId });
  const adminActor = (x: Team) => ({ userId: x.admin.userId, agencyId: x.agencyId });

  it('removing a member revokes the pending invites they issued, and only theirs', async () => {
    const x = await makeTeam(db, t.ownerUrl);
    const byAdmin1 = await inviteMember(db, adminActor(x), { email: email('a'), role: 'agent' });
    const byAdmin2 = await inviteMember(db, adminActor(x), { email: email('b'), role: 'admin' });
    const byOwner = await inviteMember(db, ownerActor(x), { email: email('c'), role: 'agent' });
    expect(await inviteStatus(byAdmin1.token)).toBe('pending');
    await removeMember(db, ownerActor(x), { targetUserId: x.admin.userId });
    expect(await inviteStatus(byAdmin1.token)).toBe('revoked');
    expect(await inviteStatus(byAdmin2.token)).toBe('revoked');
    expect(await inviteStatus(byOwner.token)).toBe('pending');
  });

  it('demoting an admin to agent revokes their pending invites', async () => {
    const x = await makeTeam(db, t.ownerUrl);
    const inv = await inviteMember(db, adminActor(x), { email: email('a'), role: 'agent' });
    await changeRole(db, ownerActor(x), { targetUserId: x.admin.userId, role: 'agent' });
    expect(await inviteStatus(inv.token)).toBe('revoked');
  });

  it('demoting an owner to admin revokes their owner invites but keeps their admin and agent invites', async () => {
    const x = await makeTeam(db, t.ownerUrl);
    const second = await makeUser(db, 'second');
    await withClient(t.ownerUrl, (c) =>
      c.query("insert into memberships (agency_id, user_id, role) values ($1, $2, 'owner')", [
        x.agencyId,
        second.userId,
      ]),
    );
    const secondActor = { userId: second.userId, agencyId: x.agencyId };
    const asOwner = await inviteMember(db, secondActor, { email: email('o'), role: 'owner' });
    const asAdmin = await inviteMember(db, secondActor, { email: email('a'), role: 'admin' });
    const asAgent = await inviteMember(db, secondActor, { email: email('g'), role: 'agent' });
    await changeRole(db, ownerActor(x), { targetUserId: second.userId, role: 'admin' });
    expect(await inviteStatus(asOwner.token)).toBe('revoked');
    expect(await inviteStatus(asAdmin.token)).toBe('pending');
    expect(await inviteStatus(asAgent.token)).toBe('pending');
  });

  it('the revocation also happens for a change made outside the functions (same transaction, by trigger)', async () => {
    const x = await makeTeam(db, t.ownerUrl);
    const inv = await inviteMember(db, adminActor(x), { email: email('a'), role: 'agent' });
    await withClient(t.ownerUrl, async (c) => {
      await c.query('begin');
      await c.query("update memberships set role = 'agent' where user_id = $1", [x.admin.userId]);
      // Visible inside the same transaction, before commit.
      const r = await c.query<{ revoked: boolean }>(
        'select revoked_at is not null as revoked from invites where agency_id = $1',
        [x.agencyId],
      );
      expect(r.rows).toEqual([{ revoked: true }]);
      await c.query('rollback');
    });
    expect(await inviteStatus(inv.token)).toBe('pending');
  });

  it('an invite from a member who was removed cannot be accepted', async () => {
    const x = await makeTeam(db, t.ownerUrl);
    const invitee = await makeUser(db, 'invitee');
    const inv = await inviteMember(db, adminActor(x), { email: invitee.email, role: 'agent' });
    await removeMember(db, ownerActor(x), { targetUserId: x.admin.userId });
    expect(await code(acceptInvite(db, { userId: invitee.userId, token: inv.token }))).toBe(
      'invite_revoked',
    );
  });

  it('an admin cannot revoke an owner invite, by the function or the repository; an owner can', async () => {
    const x = await makeTeam(db, t.ownerUrl);
    const ownerInvite = await inviteMember(db, ownerActor(x), { email: email('o'), role: 'owner' });
    const agentInvite = await inviteMember(db, ownerActor(x), { email: email('g'), role: 'agent' });
    expect(
      await asApp(x.agencyId, x.admin.userId, 'select app_revoke_invite($1)', [
        ownerInvite.inviteId,
      ]),
    ).toMatchObject(FORBIDDEN);
    expect(
      await code(
        db.withTenant(x.agencyId, x.admin.userId, (c) => invites.revoke(c, ownerInvite.inviteId)),
      ),
    ).toBe('forbidden');
    expect(await inviteStatus(ownerInvite.token)).toBe('pending');
    // An admin may revoke invites an admin could have issued, even if an owner issued them.
    expect(
      await db.withTenant(x.agencyId, x.admin.userId, (c) =>
        invites.revoke(c, agentInvite.inviteId),
      ),
    ).toBe(true);
    expect(
      await db.withTenant(x.agencyId, x.owner.userId, (c) =>
        invites.revoke(c, ownerInvite.inviteId),
      ),
    ).toBe(true);
    expect(await inviteStatus(ownerInvite.token)).toBe('revoked');
  });

  it('an admin re-inviting an address replaces an invite an admin could issue, but not an owner invite', async () => {
    const x = await makeTeam(db, t.ownerUrl);
    const target = email('same');
    const ownerInvite = await inviteMember(db, ownerActor(x), { email: target, role: 'owner' });
    const replacement = await inviteMember(db, adminActor(x), { email: target, role: 'agent' });
    expect(await inviteStatus(ownerInvite.token)).toBe('pending');
    expect(await inviteStatus(replacement.token)).toBe('pending');
    const again = await inviteMember(db, adminActor(x), { email: target, role: 'admin' });
    expect(await inviteStatus(replacement.token)).toBe('revoked');
    expect(await inviteStatus(again.token)).toBe('pending');
    expect(await inviteStatus(ownerInvite.token)).toBe('pending');
    // An owner re-inviting replaces everything pending for the address.
    const byOwner = await inviteMember(db, ownerActor(x), { email: target, role: 'agent' });
    expect(await inviteStatus(ownerInvite.token)).toBe('revoked');
    expect(await inviteStatus(again.token)).toBe('revoked');
    expect(await inviteStatus(byOwner.token)).toBe('pending');
  });
});

describe('renameAgency', () => {
  it('lets an admin rename (audited as the admin) and refuses an agent, in the service and the database', async () => {
    const x = await makeTeam(db, t.ownerUrl);
    expect(
      await code(
        renameAgency(db, { userId: x.agent.userId, agencyId: x.agencyId }, 'Agent rename'),
      ),
    ).toBe('forbidden');
    await renameAgency(db, { userId: x.admin.userId, agencyId: x.agencyId }, '  New name  ');
    const row = await withClient(t.ownerUrl, (c) =>
      c.query<{ name: string; actor: string }>(
        `select a.name, l.actor_user_id as actor from agencies a join audit_log l on l.agency_id = a.id
          where a.id = $1 and l.action = 'agency.renamed'`,
        [x.agencyId],
      ),
    );
    expect(row.rows).toEqual([{ name: 'New name', actor: x.admin.userId }]);
    expect(
      await code(renameAgency(db, { userId: x.admin.userId, agencyId: x.agencyId }, '  ')),
    ).toBe('invalid_input');
  });
});
