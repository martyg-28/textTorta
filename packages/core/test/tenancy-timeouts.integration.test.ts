import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  DatabaseUnavailableError,
  RetryableError,
  createDatabase,
  hashInviteToken,
  inviteMember,
  type Database,
} from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import { makeAgency, makeUser, newTenancyDb } from './helpers';

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let seed: Database;
const open: Database[] = [];

beforeAll(async () => {
  ({ t, db: seed } = await newTenancyDb(dbs));
});

afterAll(async () => {
  await seed.close();
  await Promise.all(open.map((d) => d.close()));
  await cleanupTestResources(dbs, []);
});

async function database(options: Parameters<typeof createDatabase>[1]): Promise<Database> {
  const d = await createDatabase(
    { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
    options,
  );
  open.push(d);
  return d;
}

describe('ARC-02: pool sizes', () => {
  it('default to 10 on both pools, and max / maxSystem set each one', async () => {
    const d = await database({});
    expect([d.app.options.max, d.systemPool.options.max]).toEqual([10, 10]);
    const e = await database({ max: 4, maxSystem: 2 });
    expect([e.app.options.max, e.systemPool.options.max]).toEqual([4, 2]);
    const f = await database({ max: 3 });
    expect([f.app.options.max, f.systemPool.options.max]).toEqual([3, 3]);
  });

  it('refuses a size that is not a positive integer', async () => {
    for (const max of [0, -1, 1.5, Number.NaN]) {
      await expect(database({ max })).rejects.toThrow(RangeError);
      await expect(database({ maxSystem: max })).rejects.toThrow(RangeError);
    }
  });
});

describe('G5: connection timeout on both pools', () => {
  it('defaults to 5 seconds on the app pool and the system pool', async () => {
    const d = await database({ max: 2 });
    expect(d.app.options.connectionTimeoutMillis).toBe(5000);
    expect(d.systemPool.options.connectionTimeoutMillis).toBe(5000);
  });

  it('is configurable, and refuses nonsense', async () => {
    const d = await database({ max: 2, connectionTimeoutMs: 750 });
    expect(d.app.options.connectionTimeoutMillis).toBe(750);
    expect(d.systemPool.options.connectionTimeoutMillis).toBe(750);
    await expect(database({ connectionTimeoutMs: 0 })).rejects.toThrow(RangeError);
  });

  it('a system call that cannot get a connection fails in time instead of hanging', async () => {
    const d = await database({ max: 1, connectionTimeoutMs: 250 });
    const held = await d.systemPool.connect();
    try {
      const started = Date.now();
      await expect(d.system.getUser('00000000-0000-4000-8000-000000000001')).rejects.toBeInstanceOf(
        DatabaseUnavailableError,
      );
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      held.release();
    }
    // The pool recovers.
    await expect(d.system.getUser('00000000-0000-4000-8000-000000000001')).resolves.toBeNull();
  });

  it('a tenant call that cannot get a connection fails in time too', async () => {
    const a = await makeAgency(seed, 'conn-timeout');
    const d = await database({ max: 1, connectionTimeoutMs: 250 });
    const held = await d.app.connect();
    try {
      await expect(
        d.withTenant(a.agencyId, a.owner.userId, (c) => c.query('select 1')),
      ).rejects.toBeInstanceOf(DatabaseUnavailableError);
    } finally {
      held.release();
    }
    await expect(
      d.withTenant(a.agencyId, a.owner.userId, (c) => c.query('select 1')),
    ).resolves.toBeDefined();
  });
});

describe('G5: a system call blocked on a held agency lock times out as retryable', () => {
  it('system.acceptInvite waits no longer than the lock timeout and fails with RetryableError(lock_timeout)', async () => {
    const a = await makeAgency(seed, 'lock-held');
    const invitee = await makeUser(seed, 'lock-invitee');
    const invite = await inviteMember(
      seed,
      { agencyId: a.agencyId, userId: a.owner.userId },
      { email: invitee.email, role: 'agent' },
    );
    const d = await database({ max: 1, lockTimeoutMs: 300 });

    // Another transaction holds the agency row (as a membership change in progress would).
    const holder = new pg.Client({ connectionString: t.ownerUrl });
    await holder.connect();
    await holder.query('begin');
    await holder.query('select 1 from agencies where id = $1 for no key update', [a.agencyId]);
    try {
      const started = Date.now();
      const error = await d.system
        .acceptInvite(hashInviteToken(invite.token), invitee.userId)
        .catch((e: unknown) => e);
      const waited = Date.now() - started;
      expect(error).toBeInstanceOf(RetryableError);
      expect(error).toMatchObject({ code: 'lock_timeout', sqlstate: '55P03' });
      expect(waited).toBeGreaterThanOrEqual(250);
      expect(waited).toBeLessThan(3000);
    } finally {
      await holder.query('rollback');
      await holder.end();
    }

    // The single pooled connection was released and is usable; the invite was not consumed.
    expect((await d.system.lookupInvite(hashInviteToken(invite.token)))?.status).toBe('pending');
    await expect(
      d.system.acceptInvite(hashInviteToken(invite.token), invitee.userId),
    ).resolves.toMatchObject({ agencyId: a.agencyId, role: 'agent' });
  });
});
