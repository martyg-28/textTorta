import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AGENCY_NAME_MAX_LENGTH,
  AGENCY_SLUG_MAX_LENGTH,
  DomainError,
  inviteMember,
  normalizeEmail,
  registerAgency,
  type Database,
} from '../src';
import type { TenancyTestDatabase } from '../src/testing';
import { makeAgency, makeUser, newTenancyDb, unique } from './helpers';

const dbs: TenancyTestDatabase[] = [];
let db: Database;

beforeAll(async () => {
  ({ db } = await newTenancyDb(dbs));
});

afterAll(async () => {
  await db.close();
  await Promise.all(dbs.map((t) => t.drop()));
});

describe('ARC-03: the shared constants agree with the database', () => {
  it('the database accepts a name of AGENCY_NAME_MAX_LENGTH characters and refuses one more', async () => {
    const u = await makeUser(db, 'dbname');
    const id = await registerAgency(db, {
      userId: u.userId,
      name: 'n'.repeat(AGENCY_NAME_MAX_LENGTH),
      slug: unique('long-name'),
    });
    expect(id).toBeTruthy();
    await expect(
      registerAgency(db, {
        userId: u.userId,
        name: 'n'.repeat(AGENCY_NAME_MAX_LENGTH + 1),
        slug: unique('too-long'),
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('the database accepts a slug of AGENCY_SLUG_MAX_LENGTH characters and refuses one more', async () => {
    const u = await makeUser(db, 'dbslug');
    const base = unique('s').replace(/[^a-z0-9]/g, '');
    const longest = base.padEnd(AGENCY_SLUG_MAX_LENGTH, 'a').slice(0, AGENCY_SLUG_MAX_LENGTH);
    await expect(
      registerAgency(db, { userId: u.userId, name: 'Slug', slug: longest }),
    ).resolves.toBeTruthy();
    await expect(
      registerAgency(db, { userId: u.userId, name: 'Slug', slug: `${longest}a` }),
    ).rejects.toBeInstanceOf(DomainError);
  });

  it('normalizeEmail gives the address the database stores', async () => {
    const owner = await makeAgency(db, 'norm');
    const raw = ` \tInvitee.${unique('x')}@Example.COM\n`;
    await inviteMember(
      db,
      { agencyId: owner.agencyId, userId: owner.owner.userId },
      { email: raw, role: 'agent' },
    );
    const stored = await db.withTenant(owner.agencyId, owner.owner.userId, (c) =>
      c.query<{ email: string }>('select email from invites where agency_id = $1', [
        owner.agencyId,
      ]),
    );
    expect(stored.rows.map((r) => r.email)).toContain(normalizeEmail(raw));
  });
});
