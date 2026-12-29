import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cookieNames,
  createDatabase,
  createSession,
  loadRuntimeConfig,
  type Database,
} from '../packages/core/src';
import { createTenancyTestDatabase, type TenancyTestDatabase } from '../packages/core/src/testing';

/**
 * Run with `npm run test:build` AFTER `npm run build`. Starts the real production server, makes a request that
 * needs two database queries wait on a lock, sends the process a real SIGTERM while it waits, then lets it go:
 * the request must finish normally (a 200), and the process must exit by itself afterwards.
 */
const repoRoot = path.resolve(import.meta.dirname, '..');
const serverJs = path.join(repoRoot, 'apps/web/.next/standalone/apps/web/server.js');

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('SIGTERM on the production server', () => {
  let tdb: TenancyTestDatabase;
  let db: Database;
  let child: ChildProcess | undefined;
  let output = '';

  beforeAll(async () => {
    tdb = await createTenancyTestDatabase();
    db = await createDatabase(
      loadRuntimeConfig({
        TT_ENV: 'test',
        DATABASE_URL: tdb.appUrl,
        DATABASE_URL_SYSTEM: tdb.systemUrl,
      }),
    );
  });

  afterAll(async () => {
    if (child?.exitCode === null) child.kill('SIGKILL');
    await db.close().catch(() => undefined);
    await tdb.drop().catch(() => undefined);
  });

  it('lets a slow in-flight request with two queries finish, then exits', async () => {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const secret = randomBytes(32).toString('base64url');
    child = spawn(process.execPath, [serverJs], {
      cwd: path.dirname(serverJs),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'production',
        TT_ENV: 'test',
        TT_ALLOW_TEST_ISSUER: '1',
        LOG_LEVEL: 'info',
        PORT: String(port),
        HOSTNAME: '127.0.0.1',
        DATABASE_URL: tdb.appUrl,
        DATABASE_URL_SYSTEM: tdb.systemUrl,
        AUTH_ISSUER: 'http://127.0.0.1:9',
        AUTH_CLIENT_ID: 'shutdown-test',
        AUTH_CLIENT_SECRET: randomBytes(24).toString('base64url'),
        AUTH_REDIRECT_URI: `${base}/api/auth/callback`,
        SESSION_SECRET: secret,
        APP_BASE_URL: base,
      },
    });
    child.stdout?.on('data', (d: Buffer) => (output += d.toString()));
    child.stderr?.on('data', (d: Buffer) => (output += d.toString()));
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child?.once('exit', (code, signal) => resolve({ code, signal })),
    );

    for (let i = 0; ; i++) {
      if (i > 150) throw new Error(`the server did not start:\n${output}`);
      if (child.exitCode !== null) throw new Error(`the server exited early:\n${output}`);
      const up = await fetch(`${base}/api/health`).then(
        (r) => r.ok,
        () => false,
      );
      if (up) break;
      await sleep(200);
    }
    expect((await fetch(`${base}/api/ready`)).status).toBe(200);

    const user = await db.system.upsertUser(
      'https://issuer.test',
      'shutdown-user',
      'shutdown.user@example.com',
      true,
    );
    const cookie = `${cookieNames(false).session}=${createSession(
      secret,
      user.userId,
      new Date(await db.system.databaseTimeMs()),
    )}`;
    expect((await fetch(`${base}/api/me`, { headers: { cookie } })).status).toBe(200);

    // Hold a lock that the first query of /api/me (reading the user) has to wait for.
    const locker = new pg.Client({ connectionString: tdb.ownerUrl });
    await locker.connect();
    await locker.query('begin');
    await locker.query('lock table users in access exclusive mode');
    try {
      const inFlight = fetch(`${base}/api/me`, { headers: { cookie } });
      await sleep(500); // the request is inside the server, waiting on the lock
      child.kill('SIGTERM');
      await sleep(500); // the server is draining; its pools must still be open
      await locker.query('rollback');
      const res = await inFlight;
      expect(res.status).toBe(200);
      expect(((await res.json()) as { user: { id: string } }).user.id).toBe(user.userId);
    } finally {
      await locker.query('rollback').catch(() => undefined);
      await locker.end();
    }

    const result = await Promise.race([
      exited,
      sleep(20_000).then(() => {
        throw new Error(`the server did not exit after SIGTERM:\n${output}`);
      }),
    ]);
    expect(
      result.signal === 'SIGTERM' || result.code === 143 || result.code === 0,
      JSON.stringify(result),
    ).toBe(true);
    expect(output).not.toMatch(/after calling end/i);
    expect(output).not.toMatch(/"status":500/);
  }, 60_000);
});
