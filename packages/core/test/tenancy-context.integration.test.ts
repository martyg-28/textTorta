import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TenantContextError, createDatabase, type Database, type TenantClient } from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import { makeTeam, newTenancyDb, type Team } from './helpers';

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let setup: Database;
let one: Database;
let A: Team;
let B: Team;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  ({ t, db: setup } = await newTenancyDb(dbs));
  A = await makeTeam(setup, t.ownerUrl, 'ctx-a');
  B = await makeTeam(setup, t.ownerUrl, 'ctx-b');
  // One connection only: any second connection a bug takes, or any reuse of a stale handle, shows.
  one = await createDatabase(
    { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
    { max: 1 },
  );
});

afterAll(async () => {
  await one.close();
  await setup.close();
  await cleanupTestResources(dbs, []);
});

describe('D6: a TenantClient is valid only inside its withTenant call', () => {
  it('rejects a query made after withTenant returned', async () => {
    let kept: TenantClient | undefined;
    await one.withTenant(A.agencyId, A.owner.userId, async (c) => {
      kept = c;
      await c.query('select 1');
    });
    expect(kept).toBeDefined();
    await expect(kept?.query('select 1')).rejects.toBeInstanceOf(TenantContextError);
    await expect(kept?.query('select 1')).rejects.toThrow(/after its withTenant call returned/);
  });

  it('rejects a query made after withTenant threw', async () => {
    let kept: TenantClient | undefined;
    await expect(
      one.withTenant(A.agencyId, A.owner.userId, async (c) => {
        kept = c;
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await expect(kept?.query('select 1')).rejects.toBeInstanceOf(TenantContextError);
  });

  it('an un-awaited query that fires after release is refused and never runs on the reused connection', async () => {
    let late: Promise<unknown> | undefined;
    await one.withTenant(A.agencyId, A.owner.userId, async (c) => {
      // Fires 100 ms from now, long after this callback has returned and the connection was released.
      setTimeout(() => {
        late = c.query('select count(*)::int as n from memberships').then(
          (r) => r,
          (e: unknown) => e,
        );
      }, 100);
    });
    // The only connection now serves another agency while the stale query fires.
    const seen = await one.withTenant(B.agencyId, B.owner.userId, async (c) => {
      await sleep(250);
      return (await c.query<{ n: number }>('select count(*)::int as n from memberships')).rows[0]
        ?.n;
    });
    expect(seen).toBe(3);
    expect(await late).toBeInstanceOf(TenantContextError);
  });

  it('an un-awaited query started inside the callback still runs before the commit', async () => {
    const pending: Promise<unknown>[] = [];
    await one.withTenant(A.agencyId, A.owner.userId, async (c) => {
      pending.push(c.query('select pg_sleep(0.05)'));
    });
    await expect(Promise.all(pending)).resolves.toHaveLength(1);
  });
});

describe('D6: nested withTenant', () => {
  it('throws a clear error instead of waiting for, or taking, a second connection', async () => {
    const outcome = await one.withTenant(A.agencyId, A.owner.userId, async (c) => {
      const nested = await one
        .withTenant(B.agencyId, B.owner.userId, async () => 'ran')
        .then(
          (v) => v,
          (e: unknown) => e,
        );
      const nestedNoActor = await one
        .withTenantNoActor(A.agencyId, async () => 'ran')
        .then(
          (v) => v,
          (e: unknown) => e,
        );
      // The outer transaction is untouched and still has its own context.
      const ctx = await c.query<{ a: string }>("select current_setting('app.agency_id') as a");
      return { nested, nestedNoActor, ctx: ctx.rows[0]?.a };
    });
    expect(outcome.nested).toBeInstanceOf(TenantContextError);
    expect((outcome.nested as Error).message).toMatch(/cannot be nested/);
    expect(outcome.nestedNoActor).toBeInstanceOf(TenantContextError);
    expect(outcome.ctx).toBe(A.agencyId);
  });

  it('a call made after the outer one has finished is fine, even from a continuation started inside it', async () => {
    let later: Promise<string> | undefined;
    await one.withTenant(A.agencyId, A.owner.userId, async () => {
      setTimeout(() => {
        later = one.withTenant(B.agencyId, B.owner.userId, async () => 'ok');
      }, 50);
    });
    await sleep(150);
    expect(await later).toBe('ok');
    expect(await one.withTenant(A.agencyId, A.owner.userId, async () => 'again')).toBe('again');
  });
});

describe('withTenant argument validation', () => {
  it('rejects a malformed or missing acting user before touching the database', async () => {
    for (const bad of ['', 'x', `${A.owner.userId}'; --`, undefined as unknown as string]) {
      await expect(one.withTenant(A.agencyId, bad, async () => 'ran')).rejects.toThrow(
        /userId must be a UUID/,
      );
    }
  });

  it('sets both settings transaction-locally and clears them afterwards', async () => {
    const inside = await one.withTenant(
      A.agencyId,
      A.admin.userId,
      async (c) =>
        (
          await c.query<{ a: string; u: string }>(
            "select current_setting('app.agency_id') as a, current_setting('app.user_id') as u",
          )
        ).rows[0],
    );
    expect(inside).toEqual({ a: A.agencyId, u: A.admin.userId });
    const after = await one.app.query<{ a: string | null; u: string | null }>(
      "select current_setting('app.agency_id', true) as a, current_setting('app.user_id', true) as u",
    );
    expect(after.rows[0]?.a ?? '').toBe('');
    expect(after.rows[0]?.u ?? '').toBe('');
    const noActor = await one.withTenantNoActor(A.agencyId, async (c) => c.userId);
    expect(noActor).toBeNull();
  });
});
