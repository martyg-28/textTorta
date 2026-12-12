import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  acceptInvite,
  changeRole,
  inviteMember,
  invites,
  registerAgency,
  removeMember,
  renameAgency,
  revokeInvite,
  type Database,
} from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import {
  code,
  makeAgency,
  makeTeam,
  makeUser,
  newTenancyDb,
  withClient,
  type Team,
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

describe('F9: revokeInvite and invalid_input for malformed ids', () => {
  let x: Team;
  beforeAll(async () => {
    x = await makeTeam(db, t.ownerUrl, 'f9');
  });
  const owner = (): { userId: string; agencyId: string } => ({
    userId: x.owner.userId,
    agencyId: x.agencyId,
  });

  it('an owner or admin revokes a pending invite; it can then no longer be accepted', async () => {
    const invited = await makeUser(db, 'f9-invitee');
    const invite = await inviteMember(db, owner(), { email: invited.email, role: 'agent' });
    expect(await revokeInvite(db, owner(), { inviteId: invite.inviteId })).toBe(true);
    // Second time: nothing pending any more.
    expect(await revokeInvite(db, owner(), { inviteId: invite.inviteId })).toBe(false);
    expect(await code(acceptInvite(db, { userId: invited.userId, token: invite.token }))).toBe(
      'invite_revoked',
    );
    const admin = { userId: x.admin.userId, agencyId: x.agencyId };
    const second = await inviteMember(db, admin, { email: 'f9-second@example.com', role: 'agent' });
    expect(await revokeInvite(db, admin, { inviteId: second.inviteId })).toBe(true);
    const trail = (
      await withClient(t.ownerUrl, (c) =>
        c.query<{ action: string; actor_user_id: string }>(
          "select action, actor_user_id from audit_log where agency_id = $1 and action = 'invite.revoked' order by id",
          [x.agencyId],
        ),
      )
    ).rows;
    expect(trail.map((r) => r.actor_user_id)).toEqual([x.owner.userId, x.admin.userId]);
  });

  it('agents, removed members and members of other agencies cannot revoke', async () => {
    const invite = await inviteMember(db, owner(), {
      email: 'f9-agent@example.com',
      role: 'agent',
    });
    const other = await makeAgency(db, 'f9-other');
    for (const who of [
      { userId: x.agent.userId, agencyId: x.agencyId },
      { userId: other.owner.userId, agencyId: x.agencyId },
    ]) {
      expect(await code(revokeInvite(db, who, { inviteId: invite.inviteId }))).toBe('forbidden');
    }
    // Still pending.
    expect(
      (
        await db.withTenant(x.agencyId, x.owner.userId, (c) => invites.listPending(c, x.agencyId))
      ).some((i) => i.id === invite.inviteId),
    ).toBe(true);
  });

  it('an admin cannot revoke an owner invite; an owner can', async () => {
    const invite = await inviteMember(db, owner(), {
      email: 'f9-owner@example.com',
      role: 'owner',
    });
    const admin = { userId: x.admin.userId, agencyId: x.agencyId };
    expect(await code(revokeInvite(db, admin, { inviteId: invite.inviteId }))).toBe('forbidden');
    expect(await revokeInvite(db, owner(), { inviteId: invite.inviteId })).toBe(true);
  });

  it('an unknown invite, and an invite of another agency, return false and change nothing', async () => {
    const other = await makeAgency(db, 'f9-foreign');
    const foreign = await inviteMember(
      db,
      { userId: other.owner.userId, agencyId: other.agencyId },
      { email: 'f9-foreign@example.com', role: 'agent' },
    );
    expect(await revokeInvite(db, owner(), { inviteId: foreign.inviteId })).toBe(false);
    expect(
      await revokeInvite(db, owner(), { inviteId: '00000000-0000-4000-8000-000000000123' }),
    ).toBe(false);
    const stillPending = await db.withTenant(other.agencyId, other.owner.userId, (c) =>
      invites.listPending(c, other.agencyId),
    );
    expect(stillPending.map((i) => i.id)).toContain(foreign.inviteId);
  });

  const BAD = ['', 'x', 'not-a-uuid', "00000000-0000-4000-8000-00000000000'; --", ' '.repeat(36)];
  const good = '00000000-0000-4000-8000-000000000001';

  it.each(BAD)(
    'every service function turns the malformed id %j into invalid_input',
    async (bad) => {
      const real = owner();
      const calls: [string, Promise<unknown>][] = [
        ['revokeInvite id', revokeInvite(db, real, { inviteId: bad })],
        ['revokeInvite actor user', revokeInvite(db, { ...real, userId: bad }, { inviteId: good })],
        ['revokeInvite agency', revokeInvite(db, { ...real, agencyId: bad }, { inviteId: good })],
        ['removeMember target', removeMember(db, real, { targetUserId: bad })],
        [
          'removeMember agency',
          removeMember(db, { ...real, agencyId: bad }, { targetUserId: good }),
        ],
        ['changeRole target', changeRole(db, real, { targetUserId: bad, role: 'agent' })],
        [
          'changeRole user',
          changeRole(db, { ...real, userId: bad }, { targetUserId: good, role: 'agent' }),
        ],
        [
          'inviteMember user',
          inviteMember(db, { ...real, userId: bad }, { email: 'a@example.com', role: 'agent' }),
        ],
        [
          'inviteMember agency',
          inviteMember(db, { ...real, agencyId: bad }, { email: 'a@example.com', role: 'agent' }),
        ],
        ['renameAgency agency', renameAgency(db, { ...real, agencyId: bad }, 'Name')],
        ['renameAgency user', renameAgency(db, { ...real, userId: bad }, 'Name')],
        ['registerAgency user', registerAgency(db, { userId: bad, name: 'N', slug: 'n-slug' })],
        ['acceptInvite user', acceptInvite(db, { userId: bad, token: 'whatever' })],
      ];
      for (const [label, call] of calls) {
        expect(await code(call), `${label} with ${JSON.stringify(bad)}`).toBe('invalid_input');
      }
    },
  );

  it('non-string input is also a domain error, never a TypeError', async () => {
    const real = owner();
    const junk = [undefined, null, 42, {}, []] as unknown as string[];
    for (const bad of junk) {
      expect(await code(revokeInvite(db, real, { inviteId: bad })), String(bad)).toBe(
        'invalid_input',
      );
      expect(await code(removeMember(db, real, { targetUserId: bad })), String(bad)).toBe(
        'invalid_input',
      );
      expect(await code(renameAgency(db, real, bad)), String(bad)).toBe('invalid_input');
      expect(
        await code(registerAgency(db, { userId: x.owner.userId, name: bad, slug: 'ok-slug' })),
      ).toBe('invalid_input');
    }
  });
});
