import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDatabase, loadRuntimeConfig } from '@texttorta/core';
import { installApp, type App } from '../lib/app';
import { GET as healthGet } from '../app/api/health/route';
import { GET as readyGet } from '../app/api/ready/route';
import { startHarness, type ApiHarness } from './harness';

let h: ApiHarness;

beforeAll(async () => {
  h = await startHarness({ pool: { max: 2, connectionTimeoutMs: 250 } });
});

afterAll(async () => {
  await h.close();
});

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

  it('needs no session and sets no cookie', async () => {
    const res = await readyGet();
    expect(res.headers.getSetCookie()).toEqual([]);
  });
});

function envFor(harness: ApiHarness): Record<string, string> {
  return {
    TT_ENV: 'test',
    DATABASE_URL: harness.t.appUrl,
    DATABASE_URL_SYSTEM: harness.t.systemUrl,
  };
}
