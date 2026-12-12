import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  getAgency,
  inviteMember,
  listMembers,
  listPendingInvites,
  removeMember,
  type Database,
} from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import { asActor, code, makeAgency, makeTeam, makeUser, newTenancyDb, withClient } from './helpers';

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

describe('system.getUser', () => {
  it('returns the stored email and verified flag, and null for an unknown id', async () => {
    const u = await makeUser(db, 'get-user', false);
    expect(await db.system.getUser(u.userId)).toEqual({
      userId: u.userId,
      email: u.email,
      emailVerified: false,
      sessionsValidAfterMs: -Infinity,
    });
    expect(await db.system.getUser('00000000-0000-4000-8000-000000000000')).toBeNull();
  });

  it('never exposes the auth subject', async () => {
    const u = await makeUser(db, 'get-user2');
    expect(Object.keys((await db.system.getUser(u.userId)) ?? {}).sort()).toEqual([
      'email',
      'emailVerified',
      'sessionsValidAfterMs',
      'userId',
    ]);
  });
});

describe('getAgency, listMembers and listPendingInvites', () => {
  it('lets every active role read the agency and the member list, with live sending off', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'views');
    for (const [who, role] of [
      [x.owner, 'owner'],
      [x.admin, 'admin'],
      [x.agent, 'agent'],
    ] as const) {
      const a = await getAgency(db, asActor(who.userId, x.agencyId));
      expect(a).toMatchObject({ id: x.agencyId, role, liveSendingEnabled: false });
      const members = await listMembers(db, asActor(who.userId, x.agencyId));
      expect(members.map((m) => [m.email, m.role]).sort()).toEqual(
        [
          [x.owner.email.toLowerCase(), 'owner'],
          [x.admin.email.toLowerCase(), 'admin'],
          [x.agent.email.toLowerCase(), 'agent'],
        ].sort(),
      );
    }
  });

  it('lists pending invites for owners and admins only', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'views-invites');
    await inviteMember(db, asActor(x.owner.userId, x.agencyId), {
      email: 'new@example.com',
      role: 'agent',
    });
    const pending = await listPendingInvites(db, asActor(x.admin.userId, x.agencyId));
    expect(pending.map((i) => [i.email, i.role])).toEqual([['new@example.com', 'agent']]);
    expect(await code(listPendingInvites(db, asActor(x.agent.userId, x.agencyId)))).toBe(
      'forbidden',
    );
  });

  it('refuses a removed member and a member of another agency, for every view', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'views-refused');
    const other = await makeAgency(db, 'views-other');
    await removeMember(db, asActor(x.owner.userId, x.agencyId), { targetUserId: x.agent.userId });
    for (const actorId of [x.agent.userId, other.owner.userId]) {
      const actor = asActor(actorId, x.agencyId);
      expect(await code(getAgency(db, actor))).toBe('forbidden');
      expect(await code(listMembers(db, actor))).toBe('forbidden');
      expect(await code(listPendingInvites(db, actor))).toBe('forbidden');
    }
  });

  it('does not list removed members', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'views-removed');
    await removeMember(db, asActor(x.owner.userId, x.agencyId), { targetUserId: x.agent.userId });
    const members = await listMembers(db, asActor(x.owner.userId, x.agencyId));
    expect(members.map((m) => m.userId).sort()).toEqual([x.owner.userId, x.admin.userId].sort());
    const rows = await withClient(t.ownerUrl, (c) =>
      c.query('select 1 from memberships where agency_id = $1 and status = $2', [
        x.agencyId,
        'removed',
      ]),
    );
    expect(rows.rowCount).toBe(1);
  });
});
