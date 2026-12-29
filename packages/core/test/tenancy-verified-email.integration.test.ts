import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listMembers, type Database } from '../src';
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

const addr = (label: string): string => `${unique(label)}@example.com`.toLowerCase();

const storedRow = (sub: string) =>
  withClient(t.ownerUrl, async (c) => {
    const { rows } = await c.query<{ id: string; email: string; email_verified: boolean }>(
      'select id, email, email_verified from users where auth_subject = $1',
      [sub],
    );
    return rows[0];
  });

describe('G6: an unverified address never replaces a verified one', () => {
  it('keeps the last verified address when the provider then asserts a different, unverified one', async () => {
    const sub = unique('sub');
    const verified = addr('verified');
    const first = await db.system.upsertUser('https://issuer.test', sub, verified, true);
    const result = await db.system.upsertUser('https://issuer.test', sub, addr('attacker'), false);
    expect(result).toEqual({ userId: first.userId, email: verified, emailVerified: true });
    expect(await storedRow(sub)).toMatchObject({ email: verified, email_verified: true });
  });

  it('keeps it when the same address is asserted unverified', async () => {
    const sub = unique('sub');
    const verified = addr('same');
    await db.system.upsertUser('https://issuer.test', sub, verified, true);
    expect(await db.system.upsertUser('https://issuer.test', sub, verified, false)).toMatchObject({
      email: verified,
      emailVerified: true,
    });
  });

  it('records the unverified candidate nowhere in the database', async () => {
    const sub = unique('sub');
    const candidate = addr('candidate-never-stored');
    await db.system.upsertUser('https://issuer.test', sub, addr('real'), true);
    await db.system.upsertUser('https://issuer.test', sub, candidate, false);
    const dump = await withClient(t.ownerUrl, async (c) => {
      const parts: string[] = [];
      for (const table of ['users', 'invites', 'audit_log', 'memberships', 'agencies']) {
        const { rows } = await c.query<{ j: string }>(
          `select row_to_json(x)::text as j from ${table} x`,
        );
        parts.push(...rows.map((r) => r.j));
      }
      return parts.join('\n');
    });
    expect(dump).not.toContain(candidate);
  });

  it('a verified address does replace another verified one (the provider is the authority)', async () => {
    const sub = unique('sub');
    const next = addr('next');
    await db.system.upsertUser('https://issuer.test', sub, addr('prev'), true);
    expect(await db.system.upsertUser('https://issuer.test', sub, next, true)).toMatchObject({
      email: next,
      emailVerified: true,
    });
  });

  it('an unverified address is replaced by anything, and becomes verified when the provider says so', async () => {
    const sub = unique('sub');
    const a = addr('a');
    const b = addr('b');
    const c = addr('c');
    await db.system.upsertUser('https://issuer.test', sub, a, false);
    expect(await db.system.upsertUser('https://issuer.test', sub, b, false)).toMatchObject({
      email: b,
      emailVerified: false,
    });
    expect(await db.system.upsertUser('https://issuer.test', sub, c, true)).toMatchObject({
      email: c,
      emailVerified: true,
    });
    expect(await db.system.upsertUser('https://issuer.test', sub, c, true)).toMatchObject({
      email: c,
      emailVerified: true,
    });
  });

  it('still validates the address it keeps the row for', async () => {
    const sub = unique('sub');
    await db.system.upsertUser('https://issuer.test', sub, addr('v'), true);
    await expect(
      db.system.upsertUser('https://issuer.test', sub, 'not an address', false),
    ).rejects.toMatchObject({
      code: 'invalid_email',
    });
  });
});

describe('G6: the member list carries the verified flag', () => {
  it('listMembers reports emailVerified per member', async () => {
    const a = await makeAgency(db, 'verified-list');
    const unverified = await makeUser(db, 'unverified-member', false);
    await addMember(t.ownerUrl, a.agencyId, unverified.userId, 'agent');
    const members = await listMembers(db, { userId: a.owner.userId, agencyId: a.agencyId });
    const flags = Object.fromEntries(members.map((m) => [m.userId, m.emailVerified]));
    expect(flags).toEqual({ [a.owner.userId]: true, [unverified.userId]: false });
  });
});
