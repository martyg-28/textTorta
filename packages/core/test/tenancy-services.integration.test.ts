import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DomainError,
  INVITE_TTL_DAYS,
  acceptInvite,
  audit,
  changeRole,
  hashInviteToken,
  inviteMember,
  invites,
  registerAgency,
  removeMember,
  type Actor,
  type Database,
  type DomainErrorCode,
  type Role,
} from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import { addMember, makeAgency, makeUser, newTenancyDb, unique, withClient } from './helpers';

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

const code = async (p: Promise<unknown>): Promise<DomainErrorCode | 'ok' | 'other'> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof DomainError ? e.code : 'other';
  }
};

const actor = (userId: string, agencyId: string): Actor => ({ userId, agencyId });

/** An agency with one member per role (owner, admin, agent), created through the real paths. */
async function team(): Promise<{
  agencyId: string;
  owner: { userId: string; email: string };
  admin: { userId: string; email: string };
  agent: { userId: string; email: string };
}> {
  const { agencyId, owner } = await makeAgency(db, 'team');
  const admin = await makeUser(db, 'admin');
  const agent = await makeUser(db, 'agent');
  await addMember(t.ownerUrl, agencyId, admin.userId, 'admin');
  await addMember(t.ownerUrl, agencyId, agent.userId, 'agent');
  return { agencyId, owner, admin, agent };
}

const roleOf = async (agencyId: string, userId: string): Promise<string | undefined> =>
  (
    await withClient(t.ownerUrl, (c) =>
      c.query<{ role: string; status: string }>(
        'select role, status from memberships where agency_id = $1 and user_id = $2',
        [agencyId, userId],
      ),
    )
  ).rows.map((r) => `${r.role}/${r.status}`)[0];

/** The audit trail as tt_app sees it from inside the agency (oldest first). */
const auditActions = async (agencyId: string): Promise<string[]> =>
  (await db.withTenantNoActor(agencyId, (c) => audit.list(c, agencyId, 1000)))
    .map((e) => e.action)
    .reverse();

describe('registerAgency', () => {
  it('creates the agency, the first owner membership and an audit row atomically', async () => {
    const { agencyId, owner } = await makeAgency(db, 'reg');
    expect(await roleOf(agencyId, owner.userId)).toBe('owner/active');
    expect(await auditActions(agencyId)).toEqual(['agency.created']);
    const memberships = await db.system.listMemberships(owner.userId);
    expect(memberships).toEqual([
      expect.objectContaining({ agencyId, role: 'owner', agencyName: 'Agency reg' }),
    ]);
  });

  it('refuses a duplicate slug, an invalid slug and an empty name, creating nothing', async () => {
    const u = await makeUser(db, 'dup');
    const slug = unique('dup').toLowerCase();
    await registerAgency(db, { userId: u.userId, name: 'One', slug });
    expect(await code(registerAgency(db, { userId: u.userId, name: 'Two', slug }))).toBe(
      'slug_taken',
    );
    for (const bad of ['Has Caps', '-lead', 'trail-', '', 'a'.repeat(70), 'under_score']) {
      expect(await code(registerAgency(db, { userId: u.userId, name: 'X', slug: bad })), bad).toBe(
        'invalid_input',
      );
    }
    expect(
      await code(registerAgency(db, { userId: u.userId, name: '   ', slug: 'ok-slug-1' })),
    ).toBe('invalid_input');
    const count = await withClient(t.ownerUrl, (c) =>
      c.query<{ n: number }>('select count(*)::int as n from agencies where slug = $1', [slug]),
    );
    expect(count.rows[0]?.n).toBe(1);
  });

  it('a failed creation leaves no half-made agency (unknown user)', async () => {
    const before = await withClient(t.ownerUrl, (c) =>
      c.query<{ n: number }>('select count(*)::int as n from agencies'),
    );
    await expect(
      registerAgency(db, {
        userId: '00000000-0000-4000-8000-000000000001',
        name: 'Ghost',
        slug: unique('ghost').toLowerCase(),
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
    const after = await withClient(t.ownerUrl, (c) =>
      c.query<{ n: number }>('select count(*)::int as n from agencies'),
    );
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
  });
});

describe('T7: service-level RBAC', () => {
  it('an agent cannot invite, remove or change roles', async () => {
    const x = await team();
    const a = actor(x.agent.userId, x.agencyId);
    expect(await code(inviteMember(db, a, { email: 'n@example.com', role: 'agent' }))).toBe(
      'forbidden',
    );
    expect(await code(removeMember(db, a, { targetUserId: x.admin.userId }))).toBe('forbidden');
    expect(await code(changeRole(db, a, { targetUserId: x.admin.userId, role: 'agent' }))).toBe(
      'forbidden',
    );
    expect(await code(changeRole(db, a, { targetUserId: x.agent.userId, role: 'owner' }))).toBe(
      'forbidden',
    );
    expect(await roleOf(x.agencyId, x.admin.userId)).toBe('admin/active');
    expect(await roleOf(x.agencyId, x.agent.userId)).toBe('agent/active');
    expect(await auditActions(x.agencyId)).toEqual(['agency.created']);
  });

  it('never trusts a role smuggled in with the actor', async () => {
    const x = await team();
    const forged = {
      userId: x.agent.userId,
      agencyId: x.agencyId,
      role: 'owner',
    } as unknown as Actor;
    expect(await code(removeMember(db, forged, { targetUserId: x.admin.userId }))).toBe(
      'forbidden',
    );
    expect(await roleOf(x.agencyId, x.admin.userId)).toBe('admin/active');
  });

  it('an admin can manage agents and admins but cannot touch owners or grant ownership', async () => {
    const x = await team();
    const a = actor(x.admin.userId, x.agencyId);
    expect(await code(removeMember(db, a, { targetUserId: x.owner.userId }))).toBe('forbidden');
    expect(await code(changeRole(db, a, { targetUserId: x.owner.userId, role: 'agent' }))).toBe(
      'forbidden',
    );
    expect(await code(changeRole(db, a, { targetUserId: x.agent.userId, role: 'owner' }))).toBe(
      'forbidden',
    );
    expect(await code(changeRole(db, a, { targetUserId: x.admin.userId, role: 'owner' }))).toBe(
      'forbidden',
    );
    expect(await code(inviteMember(db, a, { email: 'o@example.com', role: 'owner' }))).toBe(
      'forbidden',
    );
    expect(await roleOf(x.agencyId, x.owner.userId)).toBe('owner/active');

    expect(await code(inviteMember(db, a, { email: 'ok@example.com', role: 'agent' }))).toBe('ok');
    expect(await code(changeRole(db, a, { targetUserId: x.agent.userId, role: 'admin' }))).toBe(
      'ok',
    );
    expect(await roleOf(x.agencyId, x.agent.userId)).toBe('admin/active');
    expect(await code(removeMember(db, a, { targetUserId: x.agent.userId }))).toBe('ok');
    expect(await roleOf(x.agencyId, x.agent.userId)).toBe('admin/removed');
  });

  it('an owner can promote, demote and remove, each writing an audit row without personal data', async () => {
    const x = await team();
    const o = actor(x.owner.userId, x.agencyId);
    await changeRole(db, o, { targetUserId: x.admin.userId, role: 'owner' });
    await changeRole(db, o, { targetUserId: x.admin.userId, role: 'agent' });
    await removeMember(db, o, { targetUserId: x.agent.userId });
    const inv = await inviteMember(db, o, { email: 'Secret.Person@Example.com', role: 'admin' });
    expect(await auditActions(x.agencyId)).toEqual([
      'agency.created',
      'member.role_changed',
      'member.role_changed',
      'member.removed',
      'invite.created',
    ]);
    const detail = await db.withTenantNoActor(x.agencyId, (c) =>
      c.query<{ t: string }>("select string_agg(detail::text, ' ') as t from audit_log"),
    );
    expect(detail.rows[0]?.t).not.toMatch(/secret\.person|example\.com/i);
    expect(detail.rows[0]?.t).not.toContain(inv.token);
  });

  it('refuses a removed member', async () => {
    const x = await team();
    await removeMember(db, actor(x.owner.userId, x.agencyId), { targetUserId: x.admin.userId });
    const a = actor(x.admin.userId, x.agencyId);
    expect(await code(inviteMember(db, a, { email: 'n@example.com', role: 'agent' }))).toBe(
      'forbidden',
    );
    expect(await code(removeMember(db, a, { targetUserId: x.agent.userId }))).toBe('forbidden');
    expect(await code(changeRole(db, a, { targetUserId: x.agent.userId, role: 'admin' }))).toBe(
      'forbidden',
    );
    // Acting on an already-removed target is "not found", not a silent success.
    expect(
      await code(
        removeMember(db, actor(x.owner.userId, x.agencyId), { targetUserId: x.admin.userId }),
      ),
    ).toBe('not_found');
  });

  it('refuses a member of a different agency, in both directions', async () => {
    const x = await team();
    const other = await team();
    // other's owner acting on x's agency: no membership there.
    const outsider = actor(other.owner.userId, x.agencyId);
    expect(await code(inviteMember(db, outsider, { email: 'n@example.com', role: 'agent' }))).toBe(
      'forbidden',
    );
    expect(await code(removeMember(db, outsider, { targetUserId: x.agent.userId }))).toBe(
      'forbidden',
    );
    expect(
      await code(changeRole(db, outsider, { targetUserId: x.agent.userId, role: 'admin' })),
    ).toBe('forbidden');
    // x's owner acting in x's agency on a user who only belongs to the other agency: not found.
    const o = actor(x.owner.userId, x.agencyId);
    expect(await code(removeMember(db, o, { targetUserId: other.agent.userId }))).toBe('not_found');
    expect(await code(changeRole(db, o, { targetUserId: other.agent.userId, role: 'admin' }))).toBe(
      'not_found',
    );
    expect(await roleOf(other.agencyId, other.agent.userId)).toBe('agent/active');
  });

  it('rejects malformed ids and roles before reaching the database', async () => {
    const x = await team();
    expect(
      await code(removeMember(db, actor(x.owner.userId, x.agencyId), { targetUserId: 'nope' })),
    ).toBe('other');
    expect(
      await code(
        inviteMember(db, actor(x.owner.userId, x.agencyId), { email: 'bad', role: 'agent' }),
      ),
    ).toBe('invalid_email');
    expect(
      await code(
        inviteMember(db, actor(x.owner.userId, x.agencyId), {
          email: 'a@example.com',
          role: 'god' as Role,
        }),
      ),
    ).toBe('invalid_input');
  });

  describe('the last owner is protected', () => {
    it('a sole owner cannot be removed, by the service or by the database function as tt_app', async () => {
      const { agencyId, owner } = await makeAgency(db, 'sole');
      const o = actor(owner.userId, agencyId);
      expect(await code(removeMember(db, o, { targetUserId: owner.userId }))).toBe('last_owner');
      // Nobody changes their own role, so a sole owner cannot demote themselves either.
      expect(await code(changeRole(db, o, { targetUserId: owner.userId, role: 'admin' }))).toBe(
        'forbidden',
      );
      expect(await roleOf(agencyId, owner.userId)).toBe('owner/active');
      await expect(
        db.withTenant(agencyId, owner.userId, (c) =>
          c.query('select app_remove_member($1)', [owner.userId]),
        ),
      ).rejects.toMatchObject({ code: 'last_owner' });
      expect(await roleOf(agencyId, owner.userId)).toBe('owner/active');
    });

    it('the trigger itself refuses to drop the last owner, whatever the path', async () => {
      const { agencyId, owner } = await makeAgency(db, 'trig');
      for (const sql of [
        "update memberships set status = 'removed' where user_id = $1",
        "update memberships set role = 'agent' where user_id = $1",
        'delete from memberships where user_id = $1',
      ]) {
        await withClient(t.ownerUrl, async (c) => {
          await expect(c.query(sql, [owner.userId]), sql).rejects.toMatchObject({
            code: 'TT002',
            message: 'last_owner',
          });
        });
      }
      expect(await roleOf(agencyId, owner.userId)).toBe('owner/active');
    });

    it('with two owners, one may be removed but not the other', async () => {
      const x = await team();
      const second = await makeUser(db, 'second');
      await addMember(t.ownerUrl, x.agencyId, second.userId, 'owner');
      const o = actor(x.owner.userId, x.agencyId);
      await removeMember(db, o, { targetUserId: second.userId });
      expect(await code(removeMember(db, o, { targetUserId: x.owner.userId }))).toBe('last_owner');
    });

    const twoOwners = async (): Promise<{
      agencyId: string;
      a: string;
      b: string;
    }> => {
      const { agencyId, owner } = await makeAgency(db, 'race');
      const second = await makeUser(db, 'race2');
      await addMember(t.ownerUrl, agencyId, second.userId, 'owner');
      return { agencyId, a: owner.userId, b: second.userId };
    };
    const activeOwners = async (agencyId: string): Promise<number> =>
      (
        await withClient(t.ownerUrl, (c) =>
          c.query<{ n: number }>(
            "select count(*)::int as n from memberships where agency_id = $1 and role = 'owner' and status = 'active'",
            [agencyId],
          ),
        )
      ).rows[0]?.n ?? -1;

    it('two owners removing each other concurrently: exactly one ok, the other forbidden (no longer a member)', async () => {
      for (let i = 0; i < 6; i++) {
        const { agencyId, a, b } = await twoOwners();
        const results = await Promise.all([
          code(removeMember(db, actor(a, agencyId), { targetUserId: b })),
          code(removeMember(db, actor(b, agencyId), { targetUserId: a })),
        ]);
        expect([...results].sort(), JSON.stringify(results)).toEqual(['forbidden', 'ok']);
        expect(await activeOwners(agencyId)).toBe(1);
      }
    });

    it('two owners demoting each other concurrently: exactly one ok, the other forbidden (no longer an owner)', async () => {
      for (let i = 0; i < 6; i++) {
        const { agencyId, a, b } = await twoOwners();
        const results = await Promise.all([
          code(changeRole(db, actor(a, agencyId), { targetUserId: b, role: 'agent' })),
          code(changeRole(db, actor(b, agencyId), { targetUserId: a, role: 'agent' })),
        ]);
        expect([...results].sort(), JSON.stringify(results)).toEqual(['forbidden', 'ok']);
        expect(await activeOwners(agencyId)).toBe(1);
      }
    });

    it('two owners removing themselves concurrently: exactly one ok, the other last_owner', async () => {
      for (let i = 0; i < 6; i++) {
        const { agencyId, a, b } = await twoOwners();
        const results = await Promise.all([
          code(removeMember(db, actor(a, agencyId), { targetUserId: a })),
          code(removeMember(db, actor(b, agencyId), { targetUserId: b })),
        ]);
        expect([...results].sort(), JSON.stringify(results)).toEqual(['last_owner', 'ok']);
        expect(await activeOwners(agencyId)).toBe(1);
      }
    });

    it('with the first removal uncommitted, the second blocks on the agency lock, then fails on the first commit', async () => {
      const { agencyId, a, b } = await twoOwners();
      const c1 = await db.app.connect();
      const c2 = await db.app.connect();
      try {
        for (const [c, user] of [
          [c1, a],
          [c2, b],
        ] as const) {
          await c.query('begin');
          await c.query(
            "select set_config('app.agency_id', $1, true), set_config('app.user_id', $2, true)",
            [agencyId, user],
          );
        }
        await c1.query('select app_remove_member($1)', [b]);
        let settled = false;
        const second = c2
          .query('select app_remove_member($1)', [a])
          .then(
            () => 'ok',
            (e: unknown) => (e instanceof Error ? e.message : 'err'),
          )
          .finally(() => {
            settled = true;
          });
        await new Promise((r) => setTimeout(r, 400));
        expect(settled, 'second removal must wait for the first transaction').toBe(false);
        await c1.query('commit');
        // b was removed by the first transaction, so b is no longer an active member.
        expect(await second).toBe('forbidden');
        await c2.query('rollback');
      } finally {
        c1.release();
        c2.release();
      }
      expect(await roleOf(agencyId, a)).toBe('owner/active');
      expect(await roleOf(agencyId, b)).toBe('owner/removed');
    });

    it('an agency cannot be committed without an owner', async () => {
      await withClient(t.ownerUrl, async (c) => {
        await c.query('begin');
        await c.query("insert into agencies (name, slug) values ('Orphan', $1)", [
          unique('orphan').toLowerCase(),
        ]);
        await expect(c.query('commit')).rejects.toThrow(/last_owner/);
      });
    });
  });
});

describe('T8: invites', () => {
  const mkInvite = async (): Promise<{
    agencyId: string;
    owner: { userId: string; email: string };
    invitee: { userId: string; email: string };
    token: string;
    inviteId: string;
    expiresAt: Date;
  }> => {
    const { agencyId, owner } = await makeAgency(db, 'inv');
    const invitee = await makeUser(db, 'invitee');
    const r = await inviteMember(db, actor(owner.userId, agencyId), {
      email: invitee.email,
      role: 'agent',
    });
    return {
      agencyId,
      owner,
      invitee,
      token: r.token,
      inviteId: r.inviteId,
      expiresAt: r.expiresAt,
    };
  };

  it('stores only the sha256 hash, with a 7-day expiry and a 43-char random token', async () => {
    const x = await mkInvite();
    expect(x.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(INVITE_TTL_DAYS).toBe(7);
    const row = await withClient(t.ownerUrl, (c) =>
      c.query<{
        token_hash: Buffer;
        ttl: number;
        plain: number;
        anywhere: number;
        audit_hits: number;
      }>(
        `select i.token_hash,
                extract(epoch from (i.expires_at - now()))::float8 as ttl,
                (select count(*)::int from invites where token_hash = convert_to($2, 'UTF8')) as plain,
                (select count(*)::int from invites v where v::text like '%' || $2 || '%') as anywhere,
                (select count(*)::int from audit_log a where a::text like '%' || $2 || '%') as audit_hits
           from invites i where i.id = $1`,
        [x.inviteId, x.token],
      ),
    );
    const r = row.rows[0];
    expect(r?.token_hash.toString('hex')).toBe(createHash('sha256').update(x.token).digest('hex'));
    expect(r?.token_hash.equals(hashInviteToken(x.token))).toBe(true);
    expect(r?.plain).toBe(0);
    expect(r?.anywhere).toBe(0);
    expect(r?.audit_hits).toBe(0);
    const sevenDays = 7 * 24 * 3600;
    expect(r?.ttl).toBeGreaterThan(sevenDays - 120);
    expect(r?.ttl).toBeLessThanOrEqual(sevenDays);
    expect(Math.abs(x.expiresAt.getTime() - (Date.now() + sevenDays * 1000))).toBeLessThan(120_000);
  });

  it('tokens are unique and tt_app cannot read token_hash back', async () => {
    const x = await mkInvite();
    const y = await mkInvite();
    expect(x.token).not.toBe(y.token);
    for (const sql of ['select token_hash from invites', 'select * from invites']) {
      await expect(
        db.withTenantNoActor(x.agencyId, (c) => c.query(sql)),
        sql,
      ).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('the lookup works by hash and reports the status; unknown tokens give nothing', async () => {
    const x = await mkInvite();
    const found = await db.system.lookupInvite(hashInviteToken(x.token));
    expect(found).toMatchObject({
      inviteId: x.inviteId,
      agencyId: x.agencyId,
      role: 'agent',
      status: 'pending',
    });
    expect(await db.system.lookupInvite(hashInviteToken('nope'))).toBeNull();
  });

  it('accepting creates exactly one active membership with the invited role and an audit row', async () => {
    const x = await mkInvite();
    const r = await acceptInvite(db, { userId: x.invitee.userId, token: x.token });
    expect(r).toEqual({ agencyId: x.agencyId, role: 'agent' });
    expect(await roleOf(x.agencyId, x.invitee.userId)).toBe('agent/active');
    expect(await auditActions(x.agencyId)).toEqual([
      'agency.created',
      'invite.created',
      'invite.accepted',
    ]);
    expect((await db.system.lookupInvite(hashInviteToken(x.token)))?.status).toBe('accepted');
  });

  it('refuses expired, revoked, already-accepted, wrong-email and unknown tokens', async () => {
    const expired = await mkInvite();
    await withClient(t.ownerUrl, (c) =>
      c.query("update invites set expires_at = now() - interval '1 second' where id = $1", [
        expired.inviteId,
      ]),
    );
    expect(
      await code(acceptInvite(db, { userId: expired.invitee.userId, token: expired.token })),
    ).toBe('invite_expired');

    const revoked = await mkInvite();
    await db.withTenant(revoked.agencyId, revoked.owner.userId, (c) =>
      invites.revoke(c, revoked.inviteId),
    );
    expect(
      await code(acceptInvite(db, { userId: revoked.invitee.userId, token: revoked.token })),
    ).toBe('invite_revoked');

    const used = await mkInvite();
    await acceptInvite(db, { userId: used.invitee.userId, token: used.token });
    expect(await code(acceptInvite(db, { userId: used.invitee.userId, token: used.token }))).toBe(
      'invite_already_accepted',
    );

    const wrong = await mkInvite();
    const stranger = await makeUser(db, 'stranger');
    expect(await code(acceptInvite(db, { userId: stranger.userId, token: wrong.token }))).toBe(
      'invite_email_mismatch',
    );
    expect(await roleOf(wrong.agencyId, stranger.userId)).toBeUndefined();
    expect(
      await code(
        acceptInvite(db, { userId: '00000000-0000-4000-8000-000000000002', token: wrong.token }),
      ),
    ).toBe('invite_email_mismatch');
    // The failed attempts did not consume the invite.
    expect((await db.system.lookupInvite(hashInviteToken(wrong.token)))?.status).toBe('pending');

    for (const token of [
      'unknown-token',
      '',
      'x'.repeat(300),
      wrong.token + 'x',
      wrong.token.slice(1),
    ]) {
      expect(
        await code(acceptInvite(db, { userId: wrong.invitee.userId, token })),
        token.slice(0, 10),
      ).toBe('invite_not_found');
    }
    // A hash is not a token.
    const hashHex = hashInviteToken(wrong.token).toString('hex');
    expect(await code(acceptInvite(db, { userId: wrong.invitee.userId, token: hashHex }))).toBe(
      'invite_not_found',
    );
    expect(await roleOf(wrong.agencyId, wrong.invitee.userId)).toBeUndefined();
  });

  it('matches the email case-insensitively', async () => {
    const { agencyId, owner } = await makeAgency(db, 'case');
    const u = await db.system.upsertUser(
      unique('sub-case'),
      `${unique('MiXeD')}@Example.COM`,
      true,
    );
    const r = await inviteMember(db, actor(owner.userId, agencyId), {
      email: `  ${u.email.toUpperCase()} `,
      role: 'admin',
    });
    await expect(acceptInvite(db, { userId: u.userId, token: r.token })).resolves.toMatchObject({
      role: 'admin',
    });
  });

  it('two concurrent accepts of one token produce exactly one membership', async () => {
    for (let i = 0; i < 6; i++) {
      const x = await mkInvite();
      const results = await Promise.all([
        code(acceptInvite(db, { userId: x.invitee.userId, token: x.token })),
        code(acceptInvite(db, { userId: x.invitee.userId, token: x.token })),
        code(acceptInvite(db, { userId: x.invitee.userId, token: x.token })),
      ]);
      expect(
        results.filter((r) => r === 'ok'),
        JSON.stringify(results),
      ).toHaveLength(1);
      expect(results.filter((r) => r === 'invite_already_accepted')).toHaveLength(2);
      const n = await withClient(t.ownerUrl, (c) =>
        c.query<{ n: number }>(
          'select count(*)::int as n from memberships where agency_id = $1 and user_id = $2',
          [x.agencyId, x.invitee.userId],
        ),
      );
      expect(n.rows[0]?.n).toBe(1);
      const accepted = await auditActions(x.agencyId);
      expect(accepted.filter((a) => a === 'invite.accepted')).toHaveLength(1);
    }
  });

  it('a new invite for the same address revokes the older pending one', async () => {
    const x = await mkInvite();
    const again = await inviteMember(db, actor(x.owner.userId, x.agencyId), {
      email: x.invitee.email,
      role: 'admin',
    });
    expect(await code(acceptInvite(db, { userId: x.invitee.userId, token: x.token }))).toBe(
      'invite_revoked',
    );
    await expect(
      acceptInvite(db, { userId: x.invitee.userId, token: again.token }),
    ).resolves.toMatchObject({ role: 'admin' });
  });

  it('an active member cannot re-accept; a removed member can be re-invited and is reactivated', async () => {
    const x = await mkInvite();
    await acceptInvite(db, { userId: x.invitee.userId, token: x.token });
    const again = await inviteMember(db, actor(x.owner.userId, x.agencyId), {
      email: x.invitee.email,
      role: 'admin',
    });
    expect(await code(acceptInvite(db, { userId: x.invitee.userId, token: again.token }))).toBe(
      'already_member',
    );
    expect((await db.system.lookupInvite(hashInviteToken(again.token)))?.status).toBe('pending');
    await removeMember(db, actor(x.owner.userId, x.agencyId), { targetUserId: x.invitee.userId });
    await expect(
      acceptInvite(db, { userId: x.invitee.userId, token: again.token }),
    ).resolves.toMatchObject({ role: 'admin' });
    expect(await roleOf(x.agencyId, x.invitee.userId)).toBe('admin/active');
  });

  it('invites and their audit trail stay inside the agency', async () => {
    const x = await mkInvite();
    const other = await mkInvite();
    const mine = await db.withTenant(x.agencyId, x.owner.userId, (c) =>
      invites.listPending(c, x.agencyId),
    );
    expect(mine.map((i) => i.id)).toEqual([x.inviteId]);
    const trail = await db.withTenant(x.agencyId, x.owner.userId, (c) => audit.list(c, x.agencyId));
    expect(trail.every((e) => e.agencyId === x.agencyId)).toBe(true);
    expect(
      await db.withTenant(x.agencyId, x.owner.userId, (c) => invites.revoke(c, other.inviteId)),
    ).toBe(false);
    expect((await db.system.lookupInvite(hashInviteToken(other.token)))?.status).toBe('pending');
  });
});
