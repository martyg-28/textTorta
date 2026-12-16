import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { beginShutdown, closeApp, getApp, isDraining, withInFlight } from '../lib/app';
import { getViewer } from '../lib/viewer';
import { publicRoute } from '../lib/http';
import { GET as readyGet } from '../app/api/ready/route';
import { resetReadiness } from '../lib/readiness';
import { call, errorOf, startHarness, type ApiHarness } from './harness';

let h: ApiHarness;
// getViewer reads the request headers from Next's request storage; here they come from a test-controlled gate.
let headerGate: Promise<void> = Promise.resolve();
vi.mock('next/headers', () => ({
  headers: async () => {
    await headerGate;
    return new Headers();
  },
}));

beforeEach(async () => {
  resetReadiness();
  h = await startHarness();
});
afterEach(async () => {
  vi.useRealTimers();
  await h.close();
});

/** A route whose handler makes one query, waits on `gate`, then makes a second one. */
function slowRoute(gate: Promise<void>, started: () => void) {
  return publicRoute({ route: '/test/slow', skipOriginCheck: true }, async ({ app }) => {
    await app.db.system.databaseTimeMs();
    started();
    await gate;
    const second = await app.db.system.databaseTimeMs();
    return Response.json({ second });
  });
}

describe('graceful shutdown drains in-flight requests before closing the pools', () => {
  it('an in-flight request with two database calls completes during the drain; the pools close afterwards', async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    const route = slowRoute(gate, started);

    const pending = call(route, '/test/slow');
    await running;

    const shutdown = beginShutdown(30_000);
    expect(isDraining()).toBe(true);

    // The pools are still open: the second query of the request works, the request is a 200.
    open();
    const res = await pending;
    expect(res.status).toBe(200);
    await shutdown;

    // Closed now.
    await expect(h.db.system.databaseTimeMs()).rejects.toThrow();
  });

  it('withInFlight: page data access with two queries completes during the drain; the pools close afterwards', async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    const pending = withInFlight(async () => {
      await h.db.system.databaseTimeMs();
      started();
      await gate;
      return h.db.system.databaseTimeMs();
    });
    await running;
    let closed = false;
    const shutdown = beginShutdown(30_000).then(() => {
      closed = true;
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(closed).toBe(false);
    open();
    expect(Number.isFinite(await pending)).toBe(true);
    await shutdown;
    expect(closed).toBe(true);
    await expect(h.db.system.databaseTimeMs()).rejects.toThrow();
  });

  it('withInFlight releases the count when the work throws', async () => {
    await expect(withInFlight(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await beginShutdown(30_000); // resolves at once: nothing is counted any more
    expect(isDraining()).toBe(true);
  });

  it('getViewer is counted as in flight: a drain started while it waits does not close the pools under it', async () => {
    let open!: () => void;
    headerGate = new Promise<void>((r) => (open = r));
    const pending = getViewer();
    await new Promise((r) => setTimeout(r, 20));
    let closed = false;
    const shutdown = beginShutdown(30_000).then(() => {
      closed = true;
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(closed).toBe(false);
    open();
    expect(await pending).toBeNull();
    await shutdown;
    expect(closed).toBe(true);
  });

  it('GET /api/ready is 503 while draining (and does not touch the database), 200 before', async () => {
    expect((await readyGet()).status).toBe(200);
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    const pending = call(slowRoute(gate, started), '/test/slow');
    await running;
    const shutdown = beginShutdown(30_000);
    const res = await readyGet();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'unavailable' });
    open();
    await pending;
    await shutdown;
  });

  it('no new pools are built once the shutdown began: getApp refuses with 503 service_unavailable', async () => {
    await beginShutdown(30_000); // nothing in flight: closes at once
    await expect(getApp()).rejects.toMatchObject({
      info: { status: 503, code: 'service_unavailable' },
    });
    // A request that arrives now gets the JSON 503, not a fresh pool.
    const res = await call(
      publicRoute({ route: '/test/late', skipOriginCheck: true }, () =>
        Promise.resolve(Response.json({ ok: true })),
      ),
      '/test/late',
    );
    expect(res.status).toBe(503);
    expect(errorOf(res).code).toBe('service_unavailable');
    expect(res.headers.get('retry-after')).toBe('1');
  });

  it('with no app yet, a request during the drain is refused rather than creating pools', async () => {
    await closeApp(); // forget the installed app, as at a cold start
    void beginShutdown(30_000);
    await expect(getApp()).rejects.toMatchObject({ info: { status: 503 } });
  });

  it('the grace timer closes the pools when a request never finishes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const never = new Promise<void>(() => undefined);
    const route = slowRoute(never, () => undefined);
    void call(route, '/test/slow').catch(() => undefined);
    // let the first query finish on the real event loop
    vi.useRealTimers();
    await new Promise((r) => setTimeout(r, 200));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const shutdown = beginShutdown(10_000);
    await vi.advanceTimersByTimeAsync(9_999);
    await expect(
      Promise.race([shutdown.then(() => 'closed'), Promise.resolve('open')]),
    ).resolves.toBe('open');
    await vi.advanceTimersByTimeAsync(2);
    await shutdown;
    vi.useRealTimers();
    await expect(h.db.system.databaseTimeMs()).rejects.toThrow();
  });

  it('beginShutdown is idempotent', async () => {
    const a = beginShutdown(30_000);
    const b = beginShutdown(30_000);
    expect(b).toBe(a);
    await a;
  });
});
