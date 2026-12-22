/**
 * Starts everything the end-to-end tests need and keeps running until it is told to stop (Playwright starts
 * and stops it as its web server):
 *
 *   1. a throwaway PostgreSQL database, migrated, with the tt_app and tt_system test logins;
 *   2. the TEST-ONLY OIDC provider (never part of the application);
 *   3. the real production build of apps/web (the standalone server), configured to use both.
 *
 * Secrets are generated here at startup; nothing is read from a committed file. Needs DATABASE_URL_ADMIN.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { logFailure } from '../../packages/core/src/logger/logging';
import {
  BUILD_STAMP,
  sourceFingerprint,
  staleBuildProblem,
} from '../../scripts/source-fingerprint';
import { createTenancyTestDatabase, createWebhookSigner } from '../../packages/core/src/testing';
import { startTestOidcProvider } from './oidc-provider';
import { USERS } from './users';

export const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? '3100');
export const OIDC_PORT = Number(process.env.E2E_OIDC_PORT ?? '4101');
export const STACK_FILE =
  process.env.E2E_STACK_FILE ?? path.join(tmpdir(), 'texttorta-e2e-stack.json');

const repoRoot = path.resolve(import.meta.dirname, '../..');
const server = path.join(repoRoot, 'apps/web/.next/standalone/apps/web/server.js');

async function main(): Promise<void> {
  if (!existsSync(server)) {
    throw new Error('apps/web is not built: run `npm run build` before `npm run e2e`');
  }
  // P2-005: never test a build that is not made from the sources on disk.
  const stamp = path.join(repoRoot, BUILD_STAMP);
  const stale = staleBuildProblem(
    existsSync(stamp) ? readFileSync(stamp, 'utf8') : null,
    await sourceFingerprint(repoRoot),
  );
  if (stale !== null) throw new Error(stale);
  const base = `http://127.0.0.1:${WEB_PORT}`;
  const clientId = 'texttorta-e2e';
  const clientSecret = randomBytes(24).toString('base64url');
  // Signs the test webhooks. Generated per run; the sandbox provider sends nothing anywhere.
  const webhooks = createWebhookSigner();
  const db = await createTenancyTestDatabase();
  let provider: Awaited<ReturnType<typeof startTestOidcProvider>>;
  try {
    provider = await startTestOidcProvider({
      port: OIDC_PORT,
      clientId,
      clientSecret,
      redirectUris: [`${base}/api/auth/callback`],
      postLogoutRedirectUris: [base],
      users: Object.values(USERS),
    });
  } catch (error) {
    // A failed start must not leak the throwaway database.
    await db.drop().catch(() => undefined);
    throw error;
  }
  try {
    writeFileSync(
      STACK_FILE,
      JSON.stringify({
        ownerUrl: db.ownerUrl,
        base,
        issuer: provider.issuer,
        webhookKey: webhooks.privateKey,
      }),
      { mode: 0o600 },
    );
  } catch (error) {
    await Promise.allSettled([provider.close(), db.drop()]);
    throw error;
  }

  const child: ChildProcess = spawn(process.execPath, [server], {
    cwd: path.dirname(server),
    stdio: 'inherit',
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'production',
      TT_ENV: 'test',
      // The one place the test-issuer exemption of a production build is switched on (see productionRules).
      TT_ALLOW_TEST_ISSUER: '1',
      LOG_LEVEL: process.env.E2E_LOG_LEVEL ?? 'warn',
      PORT: String(WEB_PORT),
      HOSTNAME: '127.0.0.1',
      DATABASE_URL: db.appUrl,
      DATABASE_URL_SYSTEM: db.systemUrl,
      AUTH_ISSUER: provider.issuer,
      AUTH_CLIENT_ID: clientId,
      AUTH_CLIENT_SECRET: clientSecret,
      AUTH_REDIRECT_URI: `${base}/api/auth/callback`,
      SESSION_SECRET: randomBytes(32).toString('base64url'),
      APP_BASE_URL: base,
      MESSAGING_PROVIDER: 'sandbox',
      TELNYX_PUBLIC_KEY: webhooks.publicKey,
      // The live-send gate stays at its default: off.
    },
  });

  let stopping = false;
  const stop = async (code: number): Promise<void> => {
    if (stopping) return;
    stopping = true;
    if (child.exitCode === null && child.pid !== undefined) child.kill('SIGTERM');
    await Promise.allSettled([provider.close(), db.drop()]);
    process.exit(code);
  };
  child.on('exit', (code) => {
    void stop(code ?? 1);
  });
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      void stop(0);
    });
  }
}

main().catch((error: unknown) => {
  logFailure('e2e stack failed to start', error);
  process.exit(1);
});
