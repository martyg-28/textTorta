import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, removeMember, type Database, type Role } from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import { addMember, makeTeam, makeUser, newTenancyDb, withClient, type Team } from './helpers';

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;
let A: Team;
let B: Team;
/** Was an agent of A, removed through the real service path. */
let removed: { userId: string; email: string };

beforeAll(async () => {
  ({ t, db } = await newTenancyDb(dbs));
  A = await makeTeam(db, t.ownerUrl, 'wta-a');
  B = await makeTeam(db, t.ownerUrl, 'wta-b');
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

describe('F3: withTenant verifies the actor before running the callback', () => {
  it('refuses a removed member and a member of another agency with forbidden, without running the callback', async () => {
    for (const user of [removed.userId, B.owner.userId, B.agent.userId]) {
      let ran = false;
      const error = await db
        .withTenant(A.agencyId, user, async () => {
          ran = true;
        })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(error, user).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe('forbidden');
      expect(ran, user).toBe(false);
    }
  });

  it('refuses an unknown user, and a well-formed user in an unknown agency', async () => {
    const ghost = '00000000-0000-4000-8000-000000000099';
    await expect(db.withTenant(A.agencyId, ghost, async () => 1)).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(db.withTenant(ghost, A.owner.userId, async () => 1)).rejects.toMatchObject({
      code: 'forbidden',
    });
  });

  it('passes the resolved role to the callback, and null for the no-actor variant', async () => {
    const roles: [string, Role][] = [
      [A.owner.userId, 'owner'],
      [A.admin.userId, 'admin'],
      [A.agent.userId, 'agent'],
    ];
    for (const [user, role] of roles) {
      expect(await db.withTenant(A.agencyId, user, async (c) => c.role)).toBe(role);
    }
    expect(await db.withTenantNoActor(A.agencyId, async (c) => c.role)).toBeNull();
  });

  it('a member who is demoted is seen with the new role on the next call', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'act-demote');
    expect(await db.withTenant(x.agencyId, x.admin.userId, async (c) => c.role)).toBe('admin');
    await withClient(t.ownerUrl, (c) =>
      c.query("update memberships set role = 'agent' where agency_id = $1 and user_id = $2", [
        x.agencyId,
        x.admin.userId,
      ]),
    );
    expect(await db.withTenant(x.agencyId, x.admin.userId, async (c) => c.role)).toBe('agent');
  });
});
