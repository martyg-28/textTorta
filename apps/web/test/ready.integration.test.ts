import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDatabase, loadRuntimeConfig } from '@texttorta/core';
import { installApp, type App } from '../lib/app';
import { GET as healthGet } from '../app/api/health/route';
import { GET as readyGet } from '../app/api/ready/route';
import { resetReadiness } from '../lib/readiness';
import { startHarness, type ApiHarness } from './harness';

let h: ApiHarness;

beforeAll(async () => {
  h = await startHarness({ pool: { max: 2, connectionTimeoutMs: 250 } });
});

afterAll(async () => {
  await h.close();
});

// The answer is cached for a second: every test starts from a fresh probe.
beforeEach(() => resetReadiness());

const readJson = async (res: Response): Promise<unknown> => JSON.parse(await res.text());

describe('GET /api/ready (readiness) and GET /api/health (liveness)', () => {
  it('is 200 {"status":"ready"}, uncached, when both pools work', async () => {
    const res = await readyGet();
    expect(res.status).toBe(200);
    expect(await readJson(res)).toEqual({ status: 'ready' });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('is 503 {"status":"unavailable"} with no internals when a ping fails, while /api/health stays 200', async () => {
    const original = h.app;
    const failing: App = {
      ...original,
      db: {
        ...original.db,
        ping: () =>
          Promise.reject(new Error('connect ECONNREFUSED 10.1.2.3:5432 password=hunter2')),
      },
    };
    installApp(failing);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const res = await readyGet();
      const text = await res.text();
      expect(res.status).toBe(503);
      expect(JSON.parse(text)).toEqual({ status: 'unavailable' });
      expect(text).not.toMatch(/ECONNREFUSED|10\.1\.2\.3|hunter2|password/);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const logged = quiet.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('readiness check failed');
      expect(logged).not.toMatch(/ECONNREFUSED|10\.1\.2\.3|hunter2/);
      expect((await Promise.resolve(healthGet())).status).toBe(200);
    } finally {
      quiet.mockRestore();
      installApp(original);
    }
    expect((await readyGet()).status).toBe(200);
  });

  it('is 503 when the pools are really closed (the database is unusable)', async () => {
    const own = await createDatabase(loadRuntimeConfig(envFor(h)));
    await own.ping();
    const original = h.app;
    await own.close();
    installApp({ ...original, db: own });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const res = await readyGet();
      expect([res.status, await readJson(res)]).toEqual([503, { status: 'unavailable' }]);
    } finally {
      quiet.mockRestore();
      installApp(original);
    }
  });

  it('is 503 within the timeout when no connection can be had (pool exhausted)', async () => {
    const held = await Promise.all([h.db.systemPool.connect(), h.db.systemPool.connect()]);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const started = Date.now();
      const res = await readyGet();
      expect(res.status).toBe(503);
      expect(Date.now() - started).toBeLessThan(2_500);
    } finally {
      quiet.mockRestore();
      for (const c of held) c.release();
    }
    // The failure is cached for a second (a recovering database is not probed on every request).
    expect((await readyGet()).status).toBe(503);
    resetReadiness();
    expect((await readyGet()).status).toBe(200);
  });

  it('Database.ping rejects with a timeout when the database does not answer in time', async () => {
    const held = await Promise.all([h.db.app.connect(), h.db.app.connect()]);
    try {
      await expect(h.db.ping(50)).rejects.toThrow();
    } finally {
      for (const c of held) c.release();
    }
    await expect(h.db.ping()).resolves.toBeUndefined();
  });

  it('200 concurrent requests cost at most two probes (single flight, 1 s cache)', async () => {
    const original = h.app;
    let pings = 0;
    let clockReads = 0;
    const counted: App = {
      ...original,
      db: {
        ...original.db,
        ping: async (t?: number) => {
          pings += 1;
          await original.db.ping(t);
        },
        system: {
          ...original.db.system,
          databaseTimeMs: () => {
            clockReads += 1;
            return original.db.system.databaseTimeMs();
          },
        },
      },
    };
    installApp(counted);
    try {
      const results = await Promise.all(Array.from({ length: 200 }, () => readyGet()));
      expect(results.every((r) => r.status === 200)).toBe(true);
      // A second wave inside the cache window is served from the cache.
      const again = await Promise.all(Array.from({ length: 200 }, () => readyGet()));
      expect(again.every((r) => r.status === 200)).toBe(true);
      expect(pings).toBeLessThanOrEqual(2);
      expect(pings).toBeGreaterThanOrEqual(1);
      expect(clockReads).toBe(pings);
    } finally {
      installApp(original);
    }
  });

  it('Database.ping is single flight: 50 concurrent calls run one pair of select 1 queries', async () => {
    const statements: string[] = [];
    const spy = (pool: typeof h.db.app) => {
      const original = pool.query.bind(pool) as (...a: unknown[]) => unknown;
      pool.query = ((...a: unknown[]) => {
        statements.push(typeof a[0] === 'string' ? a[0] : String((a[0] as { text?: string }).text));
        return original(...a);
      }) as typeof pool.query;
      return () => {
        pool.query = original as typeof pool.query;
      };
    };
    const restore = [spy(h.db.app), spy(h.db.systemPool)];
    try {
      await Promise.all(Array.from({ length: 50 }, () => h.db.ping()));
      expect(statements.filter((q) => q === 'select 1')).toHaveLength(2);
      await h.db.ping();
      expect(statements.filter((q) => q === 'select 1')).toHaveLength(4);
    } finally {
      for (const r of restore) r();
    }
  });

  it('a stalled probe is shared, not repeated: no queries pile up behind an exhausted pool', async () => {
    const held = await Promise.all([h.db.app.connect(), h.db.app.connect()]);
    const waitingBefore = h.db.app.waitingCount;
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      // Five callers inside one flight's lifetime (2 x the timeout): one probe is queued for a connection, not five.
      const results = await Promise.allSettled(Array.from({ length: 5 }, () => h.db.ping(500)));
      expect(results.every((r) => r.status === 'rejected')).toBe(true);
      expect(h.db.app.waitingCount - waitingBefore).toBeLessThanOrEqual(1);
    } finally {
      quiet.mockRestore();
      for (const c of held) c.release();
    }
    await expect(h.db.ping()).resolves.toBeUndefined();
  });

  it('stays ready, with one warning a minute that names the skew, when the clocks are 5 minutes apart', async () => {
    const original = h.app;
    for (const offsetMs of [300_000, -300_000]) {
      resetReadiness();
      installApp(withClockOffset(original, offsetMs));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const res = await readyGet();
        expect([res.status, await readJson(res)]).toEqual([200, { status: 'ready' }]);
        const line = JSON.parse(String(warn.mock.calls[0]?.[0])) as Record<string, unknown>;
        expect(line.msg).toContain('clock');
        expect(Math.abs(Number(line.clock_skew_seconds))).toBeGreaterThan(290);
        expect(Math.abs(Number(line.clock_skew_seconds))).toBeLessThan(310);
        // Probed again after the one-second cache: still only one warning inside the minute.
        await new Promise((r) => setTimeout(r, 1_100));
        expect((await readyGet()).status).toBe(200);
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
        installApp(original);
      }
    }
    resetReadiness();
    expect((await readyGet()).status).toBe(200);
  });

  it('is 503 only when the skew passes 9 minutes (where 10-minute sessions would start to break)', async () => {
    const original = h.app;
    for (const [offsetMs, status] of [
      [8 * 60_000, 200],
      [-8 * 60_000, 200],
      [10 * 60_000, 503],
      [-10 * 60_000, 503],
    ] as const) {
      resetReadiness();
      installApp(withClockOffset(original, offsetMs));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        expect((await readyGet()).status).toBe(status);
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
        installApp(original);
      }
    }
  });

  it('needs no session and sets no cookie', async () => {
    const res = await readyGet();
    expect(res.headers.getSetCookie()).toEqual([]);
  });
});

function withClockOffset(original: App, offsetMs: number): App {
  return {
    ...original,
    db: {
      ...original.db,
      system: { ...original.db.system, databaseTimeMs: async () => Date.now() + offsetMs },
    },
  };
}

function envFor(harness: ApiHarness): Record<string, string> {
  return {
    TT_ENV: 'test',
    DATABASE_URL: harness.t.appUrl,
    DATABASE_URL_SYSTEM: harness.t.systemUrl,
  };
}

describe('READY_LOCAL_ONLY (a host with no private probe listener)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const from = (host: string): Request =>
    new Request('http://internal/api/ready', { headers: { host } });

  it('answers requests addressed to this machine and hides the probe from everything else', async () => {
    vi.stubEnv('READY_LOCAL_ONLY', 'true');
    for (const host of ['127.0.0.1:10000', 'localhost:3000', '[::1]:3000']) {
      expect((await readyGet(from(host))).status, host).toBe(200);
    }
    for (const host of [
      'app.example.com',
      '127.0.0.1.evil.example',
      'localhost.evil.example',
      '',
    ]) {
      const res = await readyGet(from(host));
      expect(res.status, host).toBe(404);
      expect(await res.text()).not.toContain('ready');
    }
    expect((await readyGet()).status).toBe(404);
  });

  it('changes nothing unless it is exactly true', async () => {
    vi.stubEnv('READY_LOCAL_ONLY', '');
    expect((await readyGet(from('app.example.com'))).status).toBe(200);
  });
});
