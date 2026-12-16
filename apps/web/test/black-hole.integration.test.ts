import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDatabase, type Database } from '@texttorta/core';
import { createTenancyTestDatabase, type TenancyTestDatabase } from '@texttorta/core/testing';
import type { App } from '../lib/app';
import { checkReady, resetReadiness } from '../lib/readiness';

/**
 * B2: a connection that stops forwarding in mid-flight (a black-holed route, a failed-over host that never sends a
 * reset) must not pin readiness at 503 until the operating system gives up (about 15 minutes). The probe's own
 * queries carry a client-side timeout, and a flight older than twice the timeout is abandoned, so once the database
 * is reachable on a NEW connection readiness recovers within a few seconds.
 */
let real: TenancyTestDatabase;
let proxy: net.Server;
let port = 0;
let swallowing = false;
const live = new Set<net.Socket>();
let db: Database;

beforeAll(async () => {
  real = await createTenancyTestDatabase();
  const target = new URL(real.appUrl);
  proxy = net.createServer((client) => {
    const upstream = net.connect(Number(target.port || 5432), target.hostname);
    live.add(client);
    live.add(upstream);
    // Connections open while `swallowing` was switched on stay silent for good, in both directions.
    let silent = false;
    const forward = (from: net.Socket, to: net.Socket): void => {
      from.on('data', (chunk) => {
        if (swallowing) silent = true;
        if (!silent) to.write(chunk);
      });
      from.on('error', () => undefined);
      from.on('close', () => to.destroy());
    };
    forward(client, upstream);
    forward(upstream, client);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  port = (proxy.address() as net.AddressInfo).port;
  const through = (url: string): string => {
    const u = new URL(url);
    u.hostname = '127.0.0.1';
    u.port = String(port);
    return u.toString();
  };
  db = await createDatabase(
    { DATABASE_URL: through(real.appUrl), DATABASE_URL_SYSTEM: through(real.systemUrl) },
    { connectionTimeoutMs: 2_000 },
  );
});

afterAll(async () => {
  resetReadiness();
  for (const s of live) s.destroy();
  await db.close().catch(() => undefined);
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
  await real.drop();
});

describe('B2: readiness recovers after a connection goes silent mid-flight', () => {
  it('both pools carry a client-side query timeout past the server statement timeout, and keepalive', () => {
    for (const pool of [db.app, db.systemPool]) {
      const options = pool.options as { query_timeout?: number; keepAlive?: boolean };
      expect(options.query_timeout).toBe(30_000 + 10_000);
      expect(options.keepAlive).toBe(true);
    }
  });

  it('ping fails within its timeout, then succeeds on a fresh connection within a few seconds', async () => {
    await expect(db.ping(1_000)).resolves.toBeUndefined();
    // Pooled connections exist now. From here on, every connection that carries traffic goes silent...
    swallowing = true;
    const t0 = Date.now();
    await expect(db.ping(500)).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(1_500);
    // ...and new connections are fine again (the route recovered; the old sockets stay black holes).
    swallowing = false;
    let recovered = false;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !recovered) {
      recovered = await db.ping(500).then(
        () => true,
        () => false,
      );
      if (!recovered) await new Promise((r) => setTimeout(r, 100));
    }
    expect(recovered).toBe(true);
    expect(Date.now() - t0).toBeLessThan(7_000);
  }, 20_000);

  it('checkReady is false while the old connections are black-holed and true again within a few seconds', async () => {
    resetReadiness();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const app = { db } as unknown as App;
      expect(await checkReady(app, Date.now, 800)).toBe(true);
      swallowing = true;
      // Wait out the 1 s answer cache so the next call probes.
      await new Promise((r) => setTimeout(r, 1_100));
      const t0 = Date.now();
      expect(await checkReady(app, Date.now, 800)).toBe(false);
      swallowing = false;
      let ready = false;
      while (Date.now() - t0 < 8_000 && !ready) {
        ready = await checkReady(app, Date.now, 800);
        if (!ready) await new Promise((r) => setTimeout(r, 200));
      }
      expect(ready).toBe(true);
      expect(Date.now() - t0).toBeLessThan(6_000);
    } finally {
      quiet.mockRestore();
      warn.mockRestore();
    }
  }, 30_000);
});
