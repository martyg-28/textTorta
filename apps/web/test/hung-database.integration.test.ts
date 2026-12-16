import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTenancyTestDatabase, type TenancyTestDatabase } from '@texttorta/core/testing';
import { closeApp } from '../lib/app';
import { resetReadiness } from '../lib/readiness';
import { GET as meGet } from '../app/api/me/route';
import { GET as readyGet } from '../app/api/ready/route';
import { call, errorOf } from './harness';

/**
 * D1: a cold start against a database that accepts the TCP connection and never answers. Readiness must answer
 * within its own 2 s budget even though the application is still being built (the pools' connection timeout is
 * longer), an API route must answer 503 service_unavailable with Retry-After (not a 500), and the failed
 * start must not be kept: the next request builds the application again.
 */
const CONNECTION_TIMEOUT_MS = 4_000;
let server: net.Server;
let port = 0;
const sockets = new Set<net.Socket>();
let real: TenancyTestDatabase;

beforeAll(async () => {
  server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    // accepted, never answered
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as net.AddressInfo).port;
  real = await createTenancyTestDatabase();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await closeApp();
  resetReadiness();
});

afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await real.drop();
});

function stubEnv(urls: { app: string; system: string }): void {
  const base = 'http://127.0.0.1:3100';
  const values: Record<string, string> = {
    TT_ENV: 'test',
    LOG_LEVEL: 'fatal',
    DATABASE_URL: urls.app,
    DATABASE_URL_SYSTEM: urls.system,
    DB_CONNECTION_TIMEOUT_MS: String(CONNECTION_TIMEOUT_MS),
    AUTH_ISSUER: 'http://127.0.0.1:4999',
    AUTH_CLIENT_ID: 'test-client',
    AUTH_REDIRECT_URI: `${base}/api/auth/callback`,
    SESSION_SECRET: randomBytes(32).toString('base64url'),
    APP_BASE_URL: base,
  };
  for (const [k, v] of Object.entries(values)) vi.stubEnv(k, v);
}

const hung = (): { app: string; system: string } => ({
  app: `postgres://tt_app_login:x@127.0.0.1:${port}/tt`,
  system: `postgres://tt_system_login:x@127.0.0.1:${port}/tt`,
});

describe('D1: cold start with a database that never answers', () => {
  it('/api/ready is 503 within its 2 s budget, not after the pools connection timeout', async () => {
    stubEnv(hung());
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const started = Date.now();
      const res = await readyGet();
      const elapsed = Date.now() - started;
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ status: 'unavailable' });
      expect(res.headers.get('retry-after')).toBe('1');
      expect(elapsed).toBeGreaterThanOrEqual(1_500);
      expect(elapsed).toBeLessThan(3_000);
      const line = JSON.parse(String(quiet.mock.calls[0]?.[0])) as Record<string, unknown>;
      expect(line.msg).toBe('readiness check failed');
      expect(line.request_id).toBe(res.headers.get('x-request-id'));
    } finally {
      quiet.mockRestore();
    }
  }, 15_000);

  it('an API route answers 503 service_unavailable with Retry-After, and the next request retries the start', async () => {
    stubEnv(hung());
    const bad = await call(meGet, '/api/me');
    expect(bad.status).toBe(503);
    expect(errorOf(bad).code).toBe('service_unavailable');
    expect(bad.headers.get('retry-after')).toBe('1');
    expect(bad.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);

    // The database comes back (the environment now points at a real one): the broken start was not kept.
    stubEnv({ app: real.appUrl, system: real.systemUrl });
    const good = await call(meGet, '/api/me');
    expect(good.status).toBe(401);
    expect(errorOf(good).code).toBe('unauthenticated');
  }, 30_000);
});
