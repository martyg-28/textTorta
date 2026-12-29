import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { USERS } from '../support/users';
import { signIn, stackInfo } from './helpers';

test.describe('sessions, cookies and redirects', () => {
  test('B6: the session cookie is httpOnly SameSite=Lax, and sign-out clears it', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await signIn(page, USERS.authUser);
    await expect(page).toHaveURL(/\/onboarding$/);
    const cookies = await context.cookies();
    const session = cookies.find((c) => c.name === 'tt_session');
    expect(session).toBeDefined();
    expect(session).toMatchObject({ httpOnly: true, sameSite: 'Lax', path: '/' });
    // http://127.0.0.1 in a non-production environment: the one case where Secure is left off.
    expect(session?.secure).toBe(false);
    expect(session?.value).not.toContain(USERS.authUser.email);
    // The session expires in about 8 hours.
    const hours = ((session?.expires ?? 0) - Date.now() / 1000) / 3600;
    expect(hours).toBeGreaterThan(7.9);
    expect(hours).toBeLessThanOrEqual(8.01);
    // Nothing script-readable.
    expect(await page.evaluate<string>('document.cookie')).not.toContain('tt_session');
    // The flow cookie is gone after the callback.
    expect(cookies.find((c) => c.name === 'tt_oidc_flow')).toBeUndefined();

    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
    expect((await context.cookies()).find((c) => c.name === 'tt_session')).toBeUndefined();
    await page.goto('/team');
    await expect(page).toHaveURL(/\/$/);
    expect((await page.request.get('/api/me')).status()).toBe(401);
    await context.close();
  });

  test('B6: a return path can only be a same-origin relative path', async ({ browser }) => {
    const { base } = stackInfo();
    for (const bad of [
      'https://evil.example/phish',
      '//evil.example/phish',
      '/\\evil.example',
      'javascript:alert(1)',
    ]) {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(`/api/auth/login?returnTo=${encodeURIComponent(bad)}`);
      await page.getByRole('link', { name: USERS.authUser.email }).click();
      await expect(page).toHaveURL(new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`));
      expect(new URL(page.url()).origin).toBe(base);
      await context.close();
    }
    // A good relative path is honoured.
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`/api/auth/login?returnTo=${encodeURIComponent('/onboarding')}`);
    await page.getByRole('link', { name: USERS.authUser.email }).click();
    await expect(page).toHaveURL(`${base}/onboarding`);
    await context.close();
  });

  test('B1: forged, altered and foreign session cookies are refused with 401', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await signIn(page, USERS.authUser);
    const good = (await context.cookies()).find((c) => c.name === 'tt_session');
    expect(good).toBeDefined();
    const value = good?.value ?? '';
    const flip = value.slice(0, -3) + (value.endsWith('AAA') ? 'BBB' : 'AAA');
    for (const forged of [flip, 'garbage', 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.', '']) {
      await context.addCookies([
        {
          name: 'tt_session',
          value: forged,
          url: stackInfo().base,
          httpOnly: true,
          sameSite: 'Lax',
        },
      ]);
      const res = await page.request.get('/api/me');
      expect(res.status(), forged).toBe(401);
      expect(await res.json()).toEqual({
        error: { code: 'unauthenticated', message: 'Authentication is required.' },
      });
      const html = await page.goto('/team');
      expect(html?.url()).toMatch(/\/$/);
    }
    await context.close();
  });

  test('B6: state-changing API requests without a matching Origin get 403', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await signIn(page, USERS.authUser);
    // The browser's own cookies, but a request that does not come from this site.
    const noOrigin = await page.request.post('/api/agencies', { data: { name: 'Forged' } });
    expect(noOrigin.status()).toBe(403);
    expect((await noOrigin.json()) as unknown).toEqual({
      error: { code: 'csrf_rejected', message: 'The request did not come from this site.' },
    });
    const evil = await page.request.post('/api/agencies', {
      data: { name: 'Forged' },
      headers: { Origin: 'https://evil.example' },
    });
    expect(evil.status()).toBe(403);
    // A real same-origin request from the page itself works.
    const fromPage = await page.evaluate(async () => {
      const r = await fetch('/api/me', { credentials: 'same-origin' });
      return r.status;
    });
    expect(fromPage).toBe(200);
    await context.close();
  });

  test('security headers on pages, API responses and static assets', async ({ page, request }) => {
    const home = await page.goto('/');
    const headers = home?.headers() ?? {};
    expect(headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(headers['content-security-policy']).not.toContain('unsafe-eval');
    expect(headers['content-security-policy']).toMatch(
      /script-src 'self' 'nonce-[^']+' 'strict-dynamic'/,
    );
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['referrer-policy']).toBe('no-referrer');
    expect(headers['x-frame-options']).toBe('DENY');
    // Next.js puts this response's nonce on its own scripts, so the strict CSP does not break the page.
    // (Browsers hide the nonce attribute from the DOM, so read the raw HTML of a fresh response.)
    const raw = await request.get('/');
    const nonce = /'nonce-([^']+)'/.exec(raw.headers()['content-security-policy'] ?? '')?.[1];
    expect(nonce).toBeTruthy();
    expect((await raw.text()).split(`nonce="${nonce}"`).length - 1).toBeGreaterThan(0);

    const api = await request.get('/api/health');
    expect(api.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(api.headers()['x-content-type-options']).toBe('nosniff');

    const script = await page.locator('script[src]').first().getAttribute('src');
    expect(script).toBeTruthy();
    const asset = await request.get(script ?? '/');
    expect(asset.status()).toBe(200);
    expect(asset.headers()['x-content-type-options']).toBe('nosniff');
    expect(asset.headers()['x-frame-options']).toBe('DENY');
  });

  test('the sign-in page loads no console errors from the CSP', async ({ page }) => {
    const problems: string[] = [];
    page.on('console', (m) => {
      if (m.type() === 'error') problems.push(m.text());
    });
    page.on('pageerror', (e) => problems.push(e.message));
    await page.goto('/');
    await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
    expect(problems).toEqual([]);
  });
});

test.describe('B2 and G4: production refuses to start without an allowed issuer', () => {
  const server = path.resolve(
    import.meta.dirname,
    '../../apps/web/.next/standalone/apps/web/server.js',
  );

  interface Started {
    /** The exit code, or null when the process was ended by a signal. */
    code: number | null;
    signal: NodeJS.Signals | null;
    /** The JSON log lines the process wrote. */
    lines: Record<string, unknown>[];
  }

  /**
   * Start the production server. A process that refuses exits by itself; one that accepts its configuration
   * logs "configuration valid", at which point it is stopped with SIGTERM by its pid. There is no timer that
   * decides the outcome: a hang fails the test through the outer deadline (SIGKILL, reported as such).
   */
  function start(env: Record<string, string>): Promise<Started> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [server], {
        cwd: path.dirname(server),
        env: {
          PATH: process.env.PATH ?? '',
          NODE_ENV: 'production',
          PORT: '3190',
          HOSTNAME: '127.0.0.1',
          DATABASE_URL: 'postgres://tt_app_login:x@127.0.0.1:5432/texttorta?sslmode=verify-full',
          DATABASE_URL_SYSTEM:
            'postgres://tt_system_login:x@127.0.0.1:5432/texttorta?sslmode=verify-full',
          AUTH_CLIENT_ID: 'client',
          AUTH_REDIRECT_URI: 'https://app.example.com/api/auth/callback',
          SESSION_SECRET: randomBytes(48).toString('base64'),
          APP_BASE_URL: 'https://app.example.com',
          TT_ENV: 'production',
          ...env,
        },
      });
      const lines: Record<string, unknown>[] = [];
      let pending = '';
      const onData = (d: Buffer): void => {
        pending += d.toString();
        const parts = pending.split('\n');
        pending = parts.pop() ?? '';
        for (const part of parts) {
          if (!part.startsWith('{')) continue;
          const parsed = JSON.parse(part) as Record<string, unknown>;
          lines.push(parsed);
          if (parsed.msg === 'configuration valid') child.kill('SIGTERM');
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      const deadline = setTimeout(() => child.kill('SIGKILL'), 30_000);
      child.on('exit', (code, signal) => {
        clearTimeout(deadline);
        resolve({ code, signal, lines });
      });
    });
  }

  const COGNITO = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_AbC123xyz';
  // The log carries only the fixed issue vocabulary (K2): the variable and the code of the rule it broke,
  // never the value or the message.
  const NOT_ALLOWED_RULE = 'AUTH_ISSUER: invalid (issuer_not_allowed)';
  const LOOPBACK_ISSUER_RULE = 'AUTH_ISSUER: invalid (loopback_issuer)';
  const HTTPS_RULE = 'AUTH_ISSUER: invalid (https_required)';
  const LOOPBACK_RULE = 'TT_ALLOW_TEST_ISSUER: invalid (loopback_only)';

  const refused = (r: Started, issues: string[]): void => {
    expect(r.code).toBe(1);
    expect(r.signal).toBeNull();
    const fatal = r.lines.filter((l) => l.level === 'fatal');
    expect(fatal).toEqual([
      { level: 'fatal', msg: 'refusing to start: invalid configuration', issues },
    ]);
    expect(r.lines.some((l) => l.msg === 'configuration valid')).toBe(false);
  };

  const ran = (r: Started): Record<string, unknown> => {
    // Stopped by our SIGTERM after it said the configuration was valid: it was running, not refusing. The
    // server handles SIGTERM itself and exits 128 + 15; a refusal is exit code 1.
    expect(r.code).toBe(143);
    expect(r.signal).toBeNull();
    expect(r.lines.some((l) => l.level === 'fatal')).toBe(false);
    const valid = r.lines.find((l) => l.msg === 'configuration valid');
    expect(valid).toBeDefined();
    return valid ?? {};
  };

  const warned = (r: Started): boolean =>
    r.lines.some((l) => l.level === 'warn' && String(l.msg).includes('TEST IDENTITY PROVIDER'));

  for (const [issuer, issues] of [
    ['https://accounts.example.com', [NOT_ALLOWED_RULE]],
    ['http://127.0.0.1:4101', [LOOPBACK_ISSUER_RULE]],
    ['http://tenant.eu.auth0.com/', [HTTPS_RULE]],
    ['https://cognito-idp.us-east-1.amazonaws.com.evil.example/us-east-1_x', [NOT_ALLOWED_RULE]],
  ] as const) {
    test(`TT_ENV=production exits 1 with the exact message for ${issuer}`, async () => {
      refused(await start({ AUTH_ISSUER: issuer }), [...issues]);
    });
  }

  test('starts (and keeps running until stopped) for a Cognito issuer, with no warning', async () => {
    const r = await start({ AUTH_ISSUER: COGNITO });
    expect(ran(r)).toMatchObject({ tt_env: 'production', test_issuer_allowed: false });
    expect(warned(r)).toBe(false);
  });

  test('starts for an Auth0 issuer, with no warning', async () => {
    const r = await start({ AUTH_ISSUER: 'https://my-agency.us.auth0.com/' });
    expect(ran(r)).toMatchObject({ tt_env: 'production', test_issuer_allowed: false });
    expect(warned(r)).toBe(false);
  });

  test('a missing issuer is refused as missing', async () => {
    refused(await start({ AUTH_ISSUER: '' }), ['AUTH_ISSUER: missing']);
  });

  test('G4: NODE_ENV=production with TT_ENV=test and no flag refuses an issuer that is not allowed', async () => {
    refused(await start({ TT_ENV: 'test', AUTH_ISSUER: 'https://accounts.example.com' }), [
      NOT_ALLOWED_RULE,
    ]);
  });

  test('G4: NODE_ENV=production with TT_ENV=development refuses it too', async () => {
    refused(await start({ TT_ENV: 'development', AUTH_ISSUER: 'https://accounts.example.com' }), [
      NOT_ALLOWED_RULE,
    ]);
  });

  test('G4: TT_ENV=test with TT_ALLOW_TEST_ISSUER=1 runs, and warns loudly', async () => {
    const r = await start({
      TT_ENV: 'test',
      TT_ALLOW_TEST_ISSUER: '1',
      AUTH_ISSUER: 'http://127.0.0.1:4101',
    });
    expect(ran(r)).toMatchObject({ tt_env: 'test', test_issuer_allowed: true });
    expect(warned(r)).toBe(true);
  });

  test('P1-05: TT_ENV=test with the flag still refuses an issuer that is not on a loopback host', async () => {
    refused(
      await start({
        TT_ENV: 'test',
        TT_ALLOW_TEST_ISSUER: '1',
        AUTH_ISSUER: 'https://accounts.example.com',
      }),
      [LOOPBACK_RULE, NOT_ALLOWED_RULE],
    );
  });

  test('P1-06: TT_ENV=production refuses a database URL without sslmode=verify-full', async () => {
    const r = await start({
      AUTH_ISSUER: COGNITO,
      DATABASE_URL: 'postgres://tt_app_login:x@127.0.0.1:5432/texttorta?sslmode=require',
      DATABASE_URL_SYSTEM: 'postgres://tt_system_login:x@127.0.0.1:5432/texttorta',
    });
    expect(r.code).toBe(1);
    const fatal = r.lines.find((l) => l.level === 'fatal');
    expect(fatal?.issues).toEqual([
      'DATABASE_URL: invalid (sslmode)',
      'DATABASE_URL_SYSTEM: invalid (sslmode)',
    ]);
    expect(JSON.stringify(r.lines)).not.toContain('tt_app_login');
  });

  test('G4: TT_ENV=production never allows it, flag or not', async () => {
    refused(
      await start({
        TT_ENV: 'production',
        TT_ALLOW_TEST_ISSUER: '1',
        AUTH_ISSUER: 'https://accounts.example.com',
      }),
      [NOT_ALLOWED_RULE],
    );
  });

  test('G4: only the exact value 1 counts as the flag', async () => {
    for (const value of ['true', 'yes', '0', '11', ' 1']) {
      refused(
        await start({
          TT_ENV: 'test',
          TT_ALLOW_TEST_ISSUER: value,
          AUTH_ISSUER: 'https://accounts.example.com',
        }),
        [NOT_ALLOWED_RULE],
      );
    }
  });
});
