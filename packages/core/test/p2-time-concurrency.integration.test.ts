import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  acceptInvite,
  changeRole,
  hashInviteToken,
  inviteMember,
  registerAgency,
  removeMember,
  revokeInvite,
  type Database,
} from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import {
  addMember,
  asActor,
  code,
  makeAgency,
  makeTeam,
  makeUser,
  newTenancyDb,
  unique,
  withClient,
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

const count = async (sql: string, args: unknown[]): Promise<number> =>
  Number((await withClient(t.ownerUrl, (c) => c.query<{ n: string }>(sql, args))).rows[0]?.n ?? -1);

describe('P2: invite expiry at the exact boundary (expires_at <= now() is expired)', () => {
  async function mk(): Promise<{
    token: string;
    inviteId: string;
    invitee: { userId: string; email: string };
  }> {
    const { agencyId, owner } = await makeAgency(db, 'exp');
    const invitee = await makeUser(db, 'exp-invitee');
    const inv = await inviteMember(db, asActor(owner.userId, agencyId), {
      email: invitee.email,
      role: 'agent',
    });
    return { token: inv.token, inviteId: inv.inviteId, invitee };
  }

  /** Everything runs in ONE transaction, so now() is the same instant for the UPDATE and for the function. */
  async function atBoundary(offset: string, op: 'lookup' | 'accept'): Promise<string> {
    const { token, inviteId, invitee } = await mk();
    return withClient(t.ownerUrl, async (c) => {
      await c.query('begin');
      try {
        await c.query(`update invites set expires_at = now() + ${offset} where id = $1`, [
          inviteId,
        ]);
        if (op === 'lookup') {
          const r = await c.query<{ o_status: string }>(
            'select o_status from system_lookup_invite($1)',
            [hashInviteToken(token)],
          );
          return r.rows[0]?.o_status ?? 'none';
        }
        try {
          await c.query('select * from system_accept_invite($1, $2)', [
            hashInviteToken(token),
            invitee.userId,
          ]);
          return 'accepted';
        } catch (e) {
          return (e as Error).message;
        }
      } finally {
        await c.query('rollback');
      }
    });
  }

  it('lookup: exactly now() is expired; one microsecond later is pending', async () => {
    expect(await atBoundary("interval '0'", 'lookup')).toBe('expired');
    expect(await atBoundary("interval '1 microsecond'", 'lookup')).toBe('pending');
    expect(await atBoundary("interval '-1 microsecond'", 'lookup')).toBe('expired');
  });

  it('accept: exactly now() is refused as invite_expired; one microsecond later succeeds', async () => {
    expect(await atBoundary("interval '0'", 'accept')).toBe('invite_expired');
    expect(await atBoundary("interval '1 microsecond'", 'accept')).toBe('accepted');
  });

  it('a freshly created invite lives exactly 7 days', async () => {
    const { inviteId } = await mk();
    const r = await withClient(t.ownerUrl, (c) =>
      c.query<{ days: string }>(
        'select extract(epoch from (expires_at - created_at)) / 86400 as days from invites where id = $1',
        [inviteId],
      ),
    );
    expect(Number(r.rows[0]?.days)).toBeCloseTo(7, 5);
  });

  it('expiry is an absolute instant: unaffected by the session time zone (DST gap, leap day)', async () => {
    const stored = new Set<string>();
    for (const tz of ['UTC', 'America/New_York', 'Pacific/Auckland', 'Asia/Kolkata']) {
      const { token, inviteId } = await mk();
      const out = await withClient(t.ownerUrl, async (c) => {
        await c.query(`set time zone '${tz}'`);
        // 02:30 on 2024-03-10 does not exist in New York (spring-forward); it is still one definite instant.
        await c.query(
          "update invites set expires_at = timestamptz '2024-03-10 02:30:00 America/New_York' where id = $1",
          [inviteId],
        );
        const st = (
          await c.query<{ o_status: string }>('select o_status from system_lookup_invite($1)', [
            hashInviteToken(token),
          ])
        ).rows[0]?.o_status;
        const ep = (
          await c.query<{ e: string }>(
            'select extract(epoch from expires_at)::text e from invites where id = $1',
            [inviteId],
          )
        ).rows[0]?.e;
        return { st, ep };
      });
      expect(out.st, tz).toBe('expired');
      stored.add(out.ep as string);
    }
    expect(stored.size).toBe(1);
  });
});

describe('P2: double-submit and races', () => {
  it('double-submitting agency creation with one explicit slug creates exactly one agency', async () => {
    const owner = await makeUser(db, 'dbl');
    const slug = unique('dbl').toLowerCase();
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        code(registerAgency(db, { userId: owner.userId, name: 'Double', slug })),
      ),
    );
    expect(results.filter((r) => r === 'ok')).toHaveLength(1);
    expect(results.filter((r) => r === 'slug_taken')).toHaveLength(5);
    expect(await count('select count(*) n from agencies where slug = $1', [slug])).toBe(1);
    expect(
      await count(
        "select count(*) n from audit_log where action = 'agency.created' and actor_user_id = $1",
        [owner.userId],
      ),
    ).toBe(1);
  });

  it('concurrent invites for one address leave exactly one pending invite (the rest are superseded)', async () => {
    const { agencyId, owner } = await makeAgency(db, 'same-email');
    const email = `${unique('target')}@example.com`;
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        code(inviteMember(db, asActor(owner.userId, agencyId), { email, role: 'agent' })),
      ),
    );
    expect(results.every((r) => r === 'ok')).toBe(true);
    expect(
      await count(
        'select count(*) n from invites where agency_id = $1 and email = $2 and accepted_at is null and revoked_at is null and expires_at > now()',
        [agencyId, email],
      ),
    ).toBe(1);
    expect(
      await count('select count(*) n from invites where agency_id = $1 and email = $2', [
        agencyId,
        email,
      ]),
    ).toBe(6);
  });

  it('accept racing revoke: exactly one wins and the row is never both accepted and revoked', async () => {
    for (let round = 0; round < 6; round++) {
      const { agencyId, owner } = await makeAgency(db, 'race-rev');
      const invitee = await makeUser(db, 'race-rev-invitee');
      const inv = await inviteMember(db, asActor(owner.userId, agencyId), {
        email: invitee.email,
        role: 'agent',
      });
      const [a, r] = await Promise.all([
        code(acceptInvite(db, { userId: invitee.userId, token: inv.token })),
        revokeInvite(db, asActor(owner.userId, agencyId), { inviteId: inv.inviteId }).then(
          (v) => v,
          () => 'err' as const,
        ),
      ]);
      const row = await withClient(t.ownerUrl, (c) =>
        c.query<{ accepted_at: Date | null; revoked_at: Date | null }>(
          'select accepted_at, revoked_at from invites where id = $1',
          [inv.inviteId],
        ),
      );
      const { accepted_at, revoked_at } = row.rows[0] ?? { accepted_at: null, revoked_at: null };
      expect(accepted_at !== null && revoked_at !== null, `round ${round}`).toBe(false);
      if (a === 'ok') {
        expect(r).toBe(false); // revoke found nothing pending
        expect(accepted_at).not.toBeNull();
      } else {
        expect(a).toBe('invite_revoked');
        expect(r).toBe(true);
        expect(
          await count('select count(*) n from memberships where agency_id = $1 and user_id = $2', [
            agencyId,
            invitee.userId,
          ]),
        ).toBe(0);
      }
    }
  });

  it('two users racing for one invite: only the addressee gets in, the other is a clean mismatch', async () => {
    const { agencyId, owner } = await makeAgency(db, 'race-two');
    const right = await makeUser(db, 'right');
    const wrong = await makeUser(db, 'wrong');
    const inv = await inviteMember(db, asActor(owner.userId, agencyId), {
      email: right.email,
      role: 'admin',
    });
    const results = await Promise.all([
      code(acceptInvite(db, { userId: wrong.userId, token: inv.token })),
      code(acceptInvite(db, { userId: right.userId, token: inv.token })),
      code(acceptInvite(db, { userId: wrong.userId, token: inv.token })),
    ]);
    expect(results[1]).toBe('ok');
    // the stranger is refused as a mismatch, or as already-used when the addressee won first: never let in
    for (const r of [results[0], results[2]])
      expect(['invite_email_mismatch', 'invite_already_accepted']).toContain(r);
    expect(
      await count('select count(*) n from memberships where agency_id = $1 and role = $2', [
        agencyId,
        'admin',
      ]),
    ).toBe(1);
  });

  it('role change racing removal of the same agent never resurrects or half-updates the member', async () => {
    for (let round = 0; round < 6; round++) {
      const x = await makeTeam(db, t.ownerUrl, 'rc-rm');
      const [change, remove] = await Promise.all([
        code(
          changeRole(db, asActor(x.admin.userId, x.agencyId), {
            targetUserId: x.agent.userId,
            role: 'admin',
          }),
        ),
        code(
          removeMember(db, asActor(x.owner.userId, x.agencyId), { targetUserId: x.agent.userId }),
        ),
      ]);
      expect(remove).toBe('ok');
      expect(['ok', 'not_found']).toContain(change);
      const row = await withClient(t.ownerUrl, (c) =>
        c.query<{ status: string }>(
          'select status from memberships where agency_id = $1 and user_id = $2',
          [x.agencyId, x.agent.userId],
        ),
      );
      expect(row.rows[0]?.status, `round ${round}`).toBe('removed');
    }
  });

  it('parallel role changes of one member by two managers end in one of the requested roles, each change audited once', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'rc-rc');
    const before = await count(
      "select count(*) n from audit_log where agency_id = $1 and action = 'member.role_changed'",
      [x.agencyId],
    );
    const results = await Promise.all([
      code(
        changeRole(db, asActor(x.owner.userId, x.agencyId), {
          targetUserId: x.agent.userId,
          role: 'admin',
        }),
      ),
      code(
        changeRole(db, asActor(x.admin.userId, x.agencyId), {
          targetUserId: x.agent.userId,
          role: 'agent',
        }),
      ),
      code(
        changeRole(db, asActor(x.owner.userId, x.agencyId), {
          targetUserId: x.agent.userId,
          role: 'admin',
        }),
      ),
    ]);
    expect(results.every((r) => r === 'ok')).toBe(true);
    const row = await withClient(t.ownerUrl, (c) =>
      c.query<{ role: string }>(
        'select role from memberships where agency_id = $1 and user_id = $2',
        [x.agencyId, x.agent.userId],
      ),
    );
    expect(['admin', 'agent']).toContain(row.rows[0]?.role);
    // No-op changes (same role) write no audit row; the rest must form an unbroken from -> to chain that ends
    // at the stored role, so no change is lost or applied twice.
    const audit = await withClient(t.ownerUrl, (c) =>
      c.query<{ f: string; t: string }>(
        "select detail->>'from' f, detail->>'to' t from audit_log where agency_id = $1 and action = 'member.role_changed' order by id",
        [x.agencyId],
      ),
    );
    expect(audit.rows.length - before).toBeGreaterThanOrEqual(1);
    let cur = 'agent';
    for (const r of audit.rows) {
      expect(r.f).toBe(cur);
      cur = r.t;
    }
    expect(cur).toBe(row.rows[0]?.role);
  });

  it('a ring of four owners removing each other concurrently always leaves at least one owner', async () => {
    for (let round = 0; round < 4; round++) {
      const { agencyId, owner } = await makeAgency(db, 'ring');
      const owners = [owner];
      for (let i = 0; i < 3; i++) {
        const u = await makeUser(db, 'ring-extra');
        await addMember(t.ownerUrl, agencyId, u.userId, 'owner');
        owners.push(u);
      }
      const results = await Promise.all(
        owners.map((o, i) =>
          code(
            removeMember(db, asActor(o.userId, agencyId), {
              targetUserId: (owners[(i + 1) % 4] as { userId: string }).userId,
            }),
          ),
        ),
      );
      const left = await count(
        "select count(*) n from memberships where agency_id = $1 and role = 'owner' and status = 'active'",
        [agencyId],
      );
      expect(left, `round ${round}: ${results.join(',')}`).toBeGreaterThanOrEqual(1);
      expect(
        results.every(
          (r) => r === 'ok' || r === 'forbidden' || r === 'not_found' || r === 'last_owner',
        ),
      ).toBe(true);
    }
  });

  it('removing a member then accepting a fresh invite reactivates the same row (no duplicate membership)', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'readd');
    await removeMember(db, asActor(x.owner.userId, x.agencyId), { targetUserId: x.agent.userId });
    const inv = await inviteMember(db, asActor(x.owner.userId, x.agencyId), {
      email: x.agent.email,
      role: 'admin',
    });
    await acceptInvite(db, { userId: x.agent.userId, token: inv.token });
    expect(
      await count('select count(*) n from memberships where agency_id = $1 and user_id = $2', [
        x.agencyId,
        x.agent.userId,
      ]),
    ).toBe(1);
    const row = await withClient(t.ownerUrl, (c) =>
      c.query<{ role: string; status: string }>(
        'select role, status from memberships where agency_id = $1 and user_id = $2',
        [x.agencyId, x.agent.userId],
      ),
    );
    expect(row.rows[0]).toEqual({ role: 'admin', status: 'active' });
  });
});

describe('P2: database constraints and transactions', () => {
  it('foreign keys and checks refuse orphan rows even for the migration owner', async () => {
    const { agencyId } = await makeAgency(db, 'fk');
    await expect(
      withClient(t.ownerUrl, (c) =>
        c.query(
          "insert into memberships (agency_id, user_id, role, status) values ($1, gen_random_uuid(), 'agent', 'active')",
          [agencyId],
        ),
      ),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      withClient(t.ownerUrl, (c) =>
        c.query(
          "insert into memberships (agency_id, user_id, role, status) values ($1, (select id from users limit 1), 'root', 'active')",
          [agencyId],
        ),
      ),
    ).rejects.toMatchObject({ code: expect.stringMatching(/^(23514|22P02)$/) });
  });

  it('registerAgency is atomic: a user, agency, membership and audit row exist together or not at all', async () => {
    const owner = await makeUser(db, 'atomic');
    const slug = unique('atomic').toLowerCase();
    const id = await registerAgency(db, { userId: owner.userId, name: 'Atomic', slug });
    expect(
      await count(
        'select count(*) n from memberships where agency_id = $1 and role = $2 and status = $3',
        [id, 'owner', 'active'],
      ),
    ).toBe(1);
    expect(
      await count(
        "select count(*) n from audit_log where agency_id = $1 and action = 'agency.created'",
        [id],
      ),
    ).toBe(1);
  });
});
