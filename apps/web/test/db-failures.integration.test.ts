import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeAgency } from '../../../packages/core/test/helpers';
import { GET as agencyGet } from '../app/api/agencies/[agencyId]/route';
import { call, errorOf, startHarness, type ApiHarness } from './harness';

describe('ARC-04: a statement timeout and a lost connection are 503 with stable codes', () => {
  let slow: ApiHarness;

  beforeAll(async () => {
    slow = await startHarness({
      pool: { max: 4, statementTimeoutMs: 150, connectionTimeoutMs: 250 },
    });
  });

  afterAll(async () => {
    await slow.close();
  });

  /** Make every tenant transaction of the real route run `sql` instead of its own statements. */
  async function withStatement<T>(sql: string, run: () => Promise<T>): Promise<T> {
    const original = slow.app.db.withTenantRetry;
    slow.app.db.withTenantRetry = ((agencyId, userId, _fn, options) =>
      original(agencyId, userId, (client) => client.query(sql), options)) as typeof original;
    try {
      return await run();
    } finally {
      slow.app.db.withTenantRetry = original;
    }
  }

  it('pg_sleep past statement_timeout is 503 database_timeout, without Retry-After or any SQL text', async () => {
    const x = await makeAgency(slow.db, 'stmt-timeout');
    const started = Date.now();
    const res = await withStatement('select pg_sleep(3)', () =>
      call(agencyGet, `/api/agencies/${x.agencyId}`, {
        cookie: slow.cookieFor(x.owner.userId),
        params: { agencyId: x.agencyId },
      }),
    );
    expect([res.status, errorOf(res).code]).toEqual([503, 'database_timeout']);
    expect(res.headers.get('retry-after')).toBeNull();
    expect(res.text).not.toMatch(/pg_sleep|statement|canceling|57014/i);
    expect(Date.now() - started).toBeLessThan(2500);
    // The pool is fine afterwards.
    const ok = await call(agencyGet, `/api/agencies/${x.agencyId}`, {
      cookie: slow.cookieFor(x.owner.userId),
      params: { agencyId: x.agencyId },
    });
    expect(ok.status).toBe(200);
  });

  it('a connection killed mid-request is 503 service_unavailable with Retry-After', async () => {
    const x = await makeAgency(slow.db, 'conn-lost');
    const res = await withStatement('select pg_terminate_backend(pg_backend_pid())', () =>
      call(agencyGet, `/api/agencies/${x.agencyId}`, {
        cookie: slow.cookieFor(x.owner.userId),
        params: { agencyId: x.agencyId },
      }),
    );
    expect([res.status, errorOf(res).code]).toEqual([503, 'service_unavailable']);
    expect(res.headers.get('retry-after')).toBe('1');
    expect(res.text).not.toMatch(/terminat|backend|57P01|connection/i);
    const ok = await call(agencyGet, `/api/agencies/${x.agencyId}`, {
      cookie: slow.cookieFor(x.owner.userId),
      params: { agencyId: x.agencyId },
    });
    expect(ok.status).toBe(200);
  });
});
