import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_TENANT_TIMEOUTS,
  RetryableError,
  StatementTimeoutError,
  TenantTransactionError,
  createDatabase,
  inviteMember,
  mapPgError,
  renameAgency,
  retryOnConflict,
  type Database,
} from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import { makeTeam, newTenancyDb, withClient, type Team } from './helpers';

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;

beforeAll(async () => {
  ({ t, db } = await newTenancyDb(dbs));
  await withClient(t.ownerUrl, async (c) => {
    // Throwaway tables for the tests below. tt_app gets only what the test needs.
    await c.query('create table dl_probe (id int primary key, v int not null default 0)');
    await c.query('insert into dl_probe (id) values (1), (2)');
    await c.query('grant select, update on dl_probe to tt_app');
  });
});

afterAll(async () => {
  await db.close();
  await cleanupTestResources(dbs, []);
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const agencyName = async (agencyId: string): Promise<string | undefined> =>
  (
    await withClient(t.ownerUrl, (c) =>
      c.query<{ name: string }>('select name from agencies where id = $1', [agencyId]),
    )
  ).rows[0]?.name;

/** Uncaught exceptions and unhandled rejections seen while `fn` runs. */
async function captureUncaught<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; uncaught: unknown[] }> {
  const uncaught: unknown[] = [];
  const onError = (e: unknown): void => {
    uncaught.push(e);
  };
  process.on('uncaughtException', onError);
  process.on('unhandledRejection', onError);
  try {
    const result = await fn();
    await sleep(50);
    return { result, uncaught };
  } finally {
    process.off('uncaughtException', onError);
    process.off('unhandledRejection', onError);
  }
}

describe('F1: withTenant never resolves after the database rolled the transaction back', () => {
  it('a swallowed query error makes withTenant reject, and the earlier write is not persisted', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'f1-swallow');
    const before = await agencyName(x.agencyId);
    const outcome = await db
      .withTenant(x.agencyId, x.owner.userId, async (c) => {
        await c.query('select app_rename_agency($1)', ['Renamed by F1']);
        try {
          await c.query('select 1 / 0');
        } catch {
          // swallowed on purpose: the database now answers COMMIT with ROLLBACK
        }
        return 'looks fine';
      })
      .then(
        (v) => ({ resolved: v }),
        (e: unknown) => ({ rejected: e }),
      );
    expect(outcome).toHaveProperty('rejected');
    const error = (outcome as { rejected: unknown }).rejected;
    expect(error).toBeInstanceOf(TenantTransactionError);
    expect((error as Error).message).toMatch(/rolled back by the database instead of committed/);
    expect(await agencyName(x.agencyId)).toBe(before);
  });

  it('an un-awaited query that fails does the same', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'f1-unawaited');
    const before = await agencyName(x.agencyId);
    const { result } = await captureUncaught(() =>
      db
        .withTenant(x.agencyId, x.owner.userId, async (c) => {
          await c.query('select app_rename_agency($1)', ['Renamed by F1 again']);
          void c.query('select 1 / 0').catch(() => undefined);
        })
        .then(
          () => 'resolved',
          (e: unknown) => e,
        ),
    );
    expect(result).toBeInstanceOf(TenantTransactionError);
    expect(await agencyName(x.agencyId)).toBe(before);
  });

  it('the connection is usable afterwards, and a normal call still commits', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'f1-ok');
    await expect(
      db.withTenant(x.agencyId, x.owner.userId, async (c) => {
        await c.query('select app_rename_agency($1)', ['Committed']);
        return 42;
      }),
    ).resolves.toBe(42);
    expect(await agencyName(x.agencyId)).toBe('Committed');
  });

  it('a swallowed error is fine when the callback uses a savepoint', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'f1-savepoint');
    await db.withTenant(x.agencyId, x.owner.userId, async (c) => {
      await c.query('select app_rename_agency($1)', ['Kept']);
      await c.query('savepoint s');
      await c.query('select 1 / 0').catch(() => c.query('rollback to savepoint s'));
    });
    expect(await agencyName(x.agencyId)).toBe('Kept');
  });
});

describe('F4: timeouts, retryable errors and bounded retry', () => {
  let x: Team;
  beforeAll(async () => {
    x = await makeTeam(db, t.ownerUrl, 'f4');
  });

  const settingsInside = (database: Database, opts?: Parameters<Database['withTenant']>[3]) =>
    database.withTenant(
      x.agencyId,
      x.owner.userId,
      async (c) =>
        (
          await c.query<{ iso: string; lock: string; idle: string; stmt: string }>(
            `select current_setting('transaction_isolation') as iso,
                    current_setting('lock_timeout') as lock,
                    current_setting('idle_in_transaction_session_timeout') as idle,
                    current_setting('statement_timeout') as stmt`,
          )
        ).rows[0],
      opts,
    );

  it('begins READ COMMITTED with a 5s lock timeout, a 30s idle-in-transaction timeout and a 30s statement timeout', async () => {
    expect(DEFAULT_TENANT_TIMEOUTS).toEqual({
      lockTimeoutMs: 5000,
      idleInTransactionTimeoutMs: 30000,
      statementTimeoutMs: 30000,
    });
    expect(await settingsInside(db)).toEqual({
      iso: 'read committed',
      lock: '5s',
      idle: '30s',
      stmt: '30s',
    });
  });

  it('the timeouts are overridable per call and per pool, and end with the transaction', async () => {
    expect(
      await settingsInside(db, {
        lockTimeoutMs: 1500,
        idleInTransactionTimeoutMs: 2000,
        statementTimeoutMs: 120_000,
      }),
    ).toEqual({ iso: 'read committed', lock: '1500ms', idle: '2s', stmt: '2min' });
    const custom = await createDatabase(
      { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
      { max: 1, lockTimeoutMs: 700, statementTimeoutMs: 0 },
    );
    try {
      expect(await settingsInside(custom)).toMatchObject({ lock: '700ms', stmt: '0' });
      // Same (single) connection afterwards: nothing leaked past the transaction.
      const after = await custom.app.query<{ lock: string; stmt: string }>(
        "select current_setting('lock_timeout') as lock, current_setting('statement_timeout') as stmt",
      );
      expect(after.rows[0]).toEqual({ lock: '0', stmt: '0' });
    } finally {
      await custom.close();
    }
  });

  it('rejects nonsense timeouts before connecting', async () => {
    for (const bad of [-1, 1.5, Number.NaN, 2 ** 31]) {
      await expect(
        db.withTenant(x.agencyId, x.owner.userId, async () => 1, { lockTimeoutMs: bad }),
      ).rejects.toThrow(RangeError);
    }
  });

  it('a statement that runs too long fails as a StatementTimeoutError caused by 57014 (not retryable) and the pool keeps working', async () => {
    const error = await db
      .withTenant(x.agencyId, x.owner.userId, (c) => c.query('select pg_sleep(2)'), {
        statementTimeoutMs: 100,
      })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(StatementTimeoutError);
    expect(((error as Error).cause as pg.DatabaseError).code).toBe('57014');
    expect(error).not.toBeInstanceOf(RetryableError);
    expect(await db.withTenant(x.agencyId, x.owner.userId, async () => 'fine')).toBe('fine');
  });

  it('a lock timeout (55P03) surfaces as the retryable error', async () => {
    const blocker = new pg.Client({ connectionString: t.ownerUrl });
    await blocker.connect();
    try {
      await blocker.query('begin');
      await blocker.query('select 1 from agencies where id = $1 for update', [x.agencyId]);
      const started = Date.now();
      const error = await db
        .withTenant(
          x.agencyId,
          x.owner.userId,
          (c) => c.query('select app_rename_agency($1)', ['Never']),
          {
            lockTimeoutMs: 200,
          },
        )
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(error).toBeInstanceOf(RetryableError);
      expect(error).toMatchObject({ code: 'lock_timeout', sqlstate: '55P03', retryable: true });
      expect(Date.now() - started).toBeLessThan(4000);
    } finally {
      await blocker.query('rollback');
      await blocker.end();
    }
  });

  it('a deadlock (40P01) surfaces as the retryable error for exactly one of two transactions', async () => {
    let arrived = 0;
    let bothArrived!: () => void;
    const barrier = new Promise<void>((r) => (bothArrived = r));
    const run = (first: number, second: number): Promise<string> =>
      db
        .withTenant(
          x.agencyId,
          x.owner.userId,
          async (c) => {
            await c.query('update dl_probe set v = v + 1 where id = $1', [first]);
            if (++arrived === 2) bothArrived();
            await barrier;
            await c.query('update dl_probe set v = v + 1 where id = $1', [second]);
          },
          { lockTimeoutMs: 20_000 },
        )
        .then(
          () => 'ok',
          (e: unknown) =>
            e instanceof RetryableError ? `${e.code}/${e.sqlstate}` : `other: ${String(e)}`,
        );
    const results = await Promise.all([run(1, 2), run(2, 1)]);
    expect([...results].sort()).toEqual(['deadlock_detected/40P01', 'ok']);
  });

  it('a serialization failure (40001) maps to the retryable error', async () => {
    const a = new pg.Client({ connectionString: t.ownerUrl });
    const b = new pg.Client({ connectionString: t.ownerUrl });
    await Promise.all([a.connect(), b.connect()]);
    try {
      await a.query('begin isolation level repeatable read');
      await a.query('select v from dl_probe where id = 1');
      await b.query('update dl_probe set v = v + 100 where id = 1');
      let raw: unknown;
      try {
        await a.query('update dl_probe set v = 0 where id = 1');
      } catch (e) {
        raw = e;
      }
      expect(raw).toBeInstanceOf(pg.DatabaseError);
      expect((raw as pg.DatabaseError).code).toBe('40001');
      const mapped = mapPgError(raw);
      expect(mapped).toBeInstanceOf(RetryableError);
      expect(mapped).toMatchObject({ code: 'serialization_failure', sqlstate: '40001' });
    } finally {
      await a.query('rollback').catch(() => undefined);
      await Promise.all([a.end(), b.end()]);
    }
  });

  describe('withTenantRetry', () => {
    const lockRow = async (): Promise<pg.Client> => {
      const blocker = new pg.Client({ connectionString: t.ownerUrl });
      await blocker.connect();
      await blocker.query('begin');
      await blocker.query('select 1 from agencies where id = $1 for update', [x.agencyId]);
      return blocker;
    };

    it('runs the whole callback again and succeeds on the second attempt', async () => {
      const blocker = await lockRow();
      let attempts = 0;
      try {
        const result = await db.withTenantRetry(
          x.agencyId,
          x.owner.userId,
          async (c) => {
            attempts++;
            if (attempts === 2) await blocker.query('rollback'); // the conflict goes away
            await c.query('select app_rename_agency($1)', ['After retry']);
            return `attempt ${attempts}`;
          },
          { lockTimeoutMs: 150, baseDelayMs: 5, maxDelayMs: 20 },
        );
        expect(result).toBe('attempt 2');
        expect(attempts).toBe(2);
        expect(await agencyName(x.agencyId)).toBe('After retry');
      } finally {
        await blocker.query('rollback').catch(() => undefined);
        await blocker.end();
      }
    });

    it('gives up after the bound with the last retryable error', async () => {
      const blocker = await lockRow();
      let attempts = 0;
      try {
        const error = await db
          .withTenantRetry(
            x.agencyId,
            x.owner.userId,
            async (c) => {
              attempts++;
              await c.query('select app_rename_agency($1)', ['Never']);
            },
            { lockTimeoutMs: 100, maxAttempts: 3, baseDelayMs: 5, maxDelayMs: 20 },
          )
          .then(
            () => undefined,
            (e: unknown) => e,
          );
        expect(attempts).toBe(3);
        expect(error).toBeInstanceOf(RetryableError);
        expect(error).toMatchObject({ code: 'lock_timeout' });
      } finally {
        await blocker.query('rollback');
        await blocker.end();
      }
    });

    it('never retries anything but a retryable error', async () => {
      let attempts = 0;
      await expect(
        db.withTenantRetry(x.agencyId, x.owner.userId, async (c) => {
          attempts++;
          await c.query('select 1 / 0');
        }),
      ).rejects.toMatchObject({ code: '22012' });
      expect(attempts).toBe(1);
      attempts = 0;
      await expect(
        db.withTenantRetry(x.agencyId, x.agent.userId, async (c) => {
          attempts++;
          await c.query('select app_rename_agency($1)', ['agents may not']);
        }),
      ).rejects.toMatchObject({ code: 'forbidden' });
      expect(attempts).toBe(1);
    });

    it('does not carry state between attempts: the first attempt was rolled back', async () => {
      let attempts = 0;
      const name = await db.withTenantRetry(
        x.agencyId,
        x.owner.userId,
        async (c) => {
          attempts++;
          await c.query('select app_rename_agency($1)', [`Attempt ${attempts}`]);
          if (attempts === 1) {
            throw new RetryableError('serialization_failure', '40001');
          }
          return (await c.query<{ name: string }>('select name from agencies')).rows[0]?.name;
        },
        { baseDelayMs: 1, maxDelayMs: 2 },
      );
      expect(attempts).toBe(2);
      expect(name).toBe('Attempt 2');
    });

    it('jitters and bounds the wait, and validates its options', async () => {
      const delays: number[] = [];
      let attempts = 0;
      const started = Date.now();
      await expect(
        retryOnConflict(
          async () => {
            attempts++;
            delays.push(Date.now() - started);
            throw new RetryableError('deadlock_detected', '40P01');
          },
          { maxAttempts: 4, baseDelayMs: 30, maxDelayMs: 40 },
        ),
      ).rejects.toMatchObject({ code: 'deadlock_detected' });
      expect(attempts).toBe(4);
      // Three waits, each at most maxDelayMs (full jitter: random in [0, min(max, base * 2^n)]).
      expect(Date.now() - started).toBeLessThan(3 * 40 + 500);
      await expect(retryOnConflict(async () => 1, { maxAttempts: 0 })).rejects.toThrow(RangeError);
    });

    it('the services use it: a transient lock timeout does not reach the caller', async () => {
      const team = await makeTeam(db, t.ownerUrl, 'f4-svc');
      const blocker = new pg.Client({ connectionString: t.ownerUrl });
      await blocker.connect();
      await blocker.query('begin');
      await blocker.query('select 1 from agencies where id = $1 for update', [team.agencyId]);
      // Release shortly after the call starts; the default 5s lock timeout covers the wait, so to prove
      // the retry we need a pool with a short one.
      const quick = await createDatabase(
        { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
        { max: 2, lockTimeoutMs: 150 },
      );
      try {
        const call = renameAgency(
          quick,
          { userId: team.owner.userId, agencyId: team.agencyId },
          'Via service',
        );
        // The first attempt times out after 150 ms; the service retries (up to 3 attempts, about 450 ms).
        await sleep(220);
        await blocker.query('rollback');
        await call;
        expect(await agencyName(team.agencyId)).toBe('Via service');
        const invite = await inviteMember(
          quick,
          { userId: team.owner.userId, agencyId: team.agencyId },
          { email: 'svc@example.com', role: 'agent' },
        );
        expect(invite.token.length).toBeGreaterThan(20);
      } finally {
        await blocker.end().catch(() => undefined);
        await quick.close();
      }
    });
  });
});

describe('F5: a dropped connection while the callback awaits non-database work', () => {
  const terminateFromElsewhere = (pid: number): Promise<unknown> =>
    // A second connection of the SAME login role may terminate it; tt_owner could not without
    // pg_signal_backend.
    withClient(t.appUrl, (k) => k.query('select pg_terminate_backend($1)', [pid]));

  it('does not raise an uncaught exception, rejects, and the pool recovers', async () => {
    const one = await createDatabase(
      { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
      { max: 1 },
    );
    try {
      const x = await makeTeam(db, t.ownerUrl, 'f5');
      const { result, uncaught } = await captureUncaught(() =>
        one
          .withTenant(x.agencyId, x.owner.userId, async (c) => {
            const pid = (await c.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]
              ?.pid;
            await terminateFromElsewhere(Number(pid));
            await sleep(300); // non-database work while the connection is gone
            return 'done';
          })
          .then(
            () => undefined,
            (e: unknown) => e,
          ),
      );
      expect(uncaught).toEqual([]);
      expect(result).toBeInstanceOf(Error);
      // The broken client was discarded, not returned to the pool.
      expect(one.app.totalCount).toBe(0);
      // And the next call works on a new connection.
      expect(await one.withTenant(x.agencyId, x.owner.userId, async (c) => c.role)).toBe('owner');
    } finally {
      await one.close();
    }
  });

  it('also when the callback goes on to query the dead connection', async () => {
    const one = await createDatabase(
      { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
      { max: 1 },
    );
    try {
      const x = await makeTeam(db, t.ownerUrl, 'f5b');
      const { result, uncaught } = await captureUncaught(() =>
        one
          .withTenant(x.agencyId, x.owner.userId, async (c) => {
            const pid = (await c.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]
              ?.pid;
            await terminateFromElsewhere(Number(pid));
            await sleep(200);
            await c.query('select 1');
          })
          .then(
            () => undefined,
            (e: unknown) => e,
          ),
      );
      expect(uncaught).toEqual([]);
      expect(result).toBeInstanceOf(Error);
      expect(one.app.totalCount).toBe(0);
      expect(await one.withTenant(x.agencyId, x.owner.userId, async () => 'back')).toBe('back');
    } finally {
      await one.close();
    }
  });

  it('the idle-in-transaction timeout kills a callback that waits too long, with no uncaught error', async () => {
    const one = await createDatabase(
      { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
      { max: 1 },
    );
    try {
      const x = await makeTeam(db, t.ownerUrl, 'f5c');
      const { result, uncaught } = await captureUncaught(() =>
        one
          .withTenant(
            x.agencyId,
            x.owner.userId,
            async () => {
              await sleep(1500); // idle in transaction for longer than the limit
              return 'late';
            },
            { idleInTransactionTimeoutMs: 300 },
          )
          .then(
            () => undefined,
            (e: unknown) => e,
          ),
      );
      expect(uncaught).toEqual([]);
      expect(result).toBeInstanceOf(Error);
      expect(await one.withTenant(x.agencyId, x.owner.userId, async () => 'back')).toBe('back');
    } finally {
      await one.close();
    }
  });

  it('removes its error listener on release, so listeners do not pile up on pooled clients', async () => {
    const one = await createDatabase(
      { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
      { max: 1 },
    );
    try {
      const x = await makeTeam(db, t.ownerUrl, 'f5d');
      for (let i = 0; i < 3; i++) {
        await one.withTenant(x.agencyId, x.owner.userId, async () => undefined);
        await one
          .withTenant(x.agencyId, x.owner.userId, async () => {
            throw new Error('boom');
          })
          .catch(() => undefined);
      }
      const client = await one.app.connect();
      try {
        // pg-pool detaches its own idle listener on checkout, so anything left would be ours.
        expect(client.listenerCount('error')).toBe(0);
      } finally {
        client.release();
      }
    } finally {
      await one.close();
    }
  });
});
