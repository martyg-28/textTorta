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

test.describe('B2: production refuses to start without a Cognito issuer', () => {
  const server = path.resolve(
    import.meta.dirname,
    '../../apps/web/.next/standalone/apps/web/server.js',
  );

  function start(env: Record<string, string>): Promise<{ code: number | null; output: string }> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [server], {
        cwd: path.dirname(server),
        env: {
          PATH: process.env.PATH ?? '',
          NODE_ENV: 'production',
          PORT: '3190',
          HOSTNAME: '127.0.0.1',
          DATABASE_URL: 'postgres://tt_app_login:x@127.0.0.1:5432/texttorta',
          DATABASE_URL_SYSTEM: 'postgres://tt_system_login:x@127.0.0.1:5432/texttorta',
          AUTH_CLIENT_ID: 'client',
          AUTH_REDIRECT_URI: 'https://app.example.com/api/auth/callback',
          SESSION_SECRET: 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6',
          APP_BASE_URL: 'https://app.example.com',
          TT_ENV: 'production',
          ...env,
        },
      });
      let output = '';
      child.stdout.on('data', (d: Buffer) => (output += d.toString()));
      child.stderr.on('data', (d: Buffer) => (output += d.toString()));
      child.on('exit', (code) => resolve({ code, output }));
      // A server that is going to run will not exit: stop it by its pid.
      setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGTERM');
      }, 12_000);
    });
  }

  for (const issuer of [
    'https://accounts.example.com',
    'http://127.0.0.1:4101',
    'https://cognito-idp.us-east-1.amazonaws.com.evil.example/us-east-1_x',
  ]) {
    test(`exits non-zero for ${issuer}`, async () => {
      const { code, output } = await start({ AUTH_ISSUER: issuer });
      expect(code).toBe(1);
      expect(output).toContain('refusing to start');
      expect(output).toContain('AUTH_ISSUER');
    });
  }

  test('starts (and keeps running) for a Cognito issuer', async () => {
    const { code, output } = await start({
      AUTH_ISSUER: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_AbC123xyz',
    });
    // Killed by us after 12 s: it was still running.
    expect(code).not.toBe(1);
    expect(output).toContain('configuration valid');
  });
});
