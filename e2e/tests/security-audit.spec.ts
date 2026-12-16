import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { USERS } from '../support/users';
import { signIn, stackInfo } from './helpers';

/**
 * Release security audit (phase 3), against the real production build. Every test asserts the SECURE
 * behaviour. Where the attack currently succeeds the test is marked `test.fail()` and names the finding
 * (SEC-nn) of the audit report: the suite stays green while the defect is on record, and turns red (an
 * "expected to fail, but passed" error) once it is fixed, at which point the marker must be removed.
 */

const HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
} as const;

test.describe('3.11 and 3.12: CORS, caching and headers on every kind of response', () => {
  test('no response grants another origin anything (no CORS headers, preflight included)', async ({
    request,
  }) => {
    const evil = { Origin: 'https://evil.example' };
    const responses = [
      await request.get('/api/health', { headers: evil }),
      await request.get('/api/me', { headers: evil }),
      await request.get('/', { headers: evil }),
      await request.fetch('/api/agencies', {
        method: 'OPTIONS',
        headers: {
          ...evil,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type',
        },
      }),
      await request.post('/api/agencies', { headers: evil, data: { name: 'Cross Origin' } }),
    ];
    for (const res of responses) {
      const names = Object.keys(res.headers());
      expect(
        names.filter((n) => n.startsWith('access-control-')),
        res.url(),
      ).toEqual([]);
    }
    expect(responses[4]?.status()).toBe(403);
  });

  test('pages and API responses of a signed-in user are never cacheable and carry every header', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await signIn(page, USERS.authUser);
    await expect(page).toHaveURL(/\/onboarding$/);
    for (const url of ['/onboarding', '/api/me', '/team', '/invite/not-a-real-token', '/nope']) {
      const res = await page.request.get(url, { maxRedirects: 0 });
      const headers = res.headers();
      expect(headers['cache-control'], url).toContain('no-store');
      for (const [name, value] of Object.entries(HEADERS)) expect(headers[name], url).toBe(value);
      expect(headers['content-security-policy'], url).toContain("frame-ancestors 'none'");
      expect(headers['content-security-policy'], url).toContain("object-src 'none'");
      expect(headers['content-security-policy'], url).toContain("base-uri 'none'");
      expect(headers['strict-transport-security'], url).toMatch(/max-age=\d{8}/);
      expect(headers['x-powered-by'], url).toBeUndefined();
    }
    // The body of an API error never names the framework, a file or a stack frame.
    const error = await page.request.get('/api/agencies/not-a-uuid');
    expect(error.status()).toBe(400);
    expect(await error.text()).toBe(
      '{"error":{"code":"invalid_input","message":"The request is invalid."}}',
    );
    await context.close();
  });

  test('user-controlled text is not reflected as markup, and inline script injection is blocked by the CSP', async ({
    page,
  }) => {
    const dialogs: string[] = [];
    const violations: string[] = [];
    page.on('dialog', (d) => {
      dialogs.push(d.message());
      void d.dismiss();
    });
    page.on('console', (m) => {
      if (/Content Security Policy/i.test(m.text())) violations.push(m.text());
    });
    const payload = '"><img src=x onerror=alert(1)><script>alert(2)</script>';
    await page.goto(`/?error=${encodeURIComponent(payload)}&x=${encodeURIComponent(payload)}`);
    await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
    expect(await page.locator('img[src="x"]').count()).toBe(0);
    await page.goto(`/invite/${encodeURIComponent(payload)}`);
    expect(await page.locator('img[src="x"]').count()).toBe(0);
    // Even markup that did get into the DOM cannot run script: inline handlers and parser-inserted inline
    // scripts have no nonce. (A script element created by an already trusted script is allowed by
    // 'strict-dynamic' by design, so that is not what is tested here.)
    await page.goto('/');
    await page.evaluate(() => {
      const i = document.createElement('img');
      i.setAttribute('onerror', 'window.__handler = true');
      i.src = 'data:image/png;base64,AAAA';
      document.body.appendChild(i);
      const a = document.createElement('a');
      a.href = 'javascript:window.__url = true';
      document.body.appendChild(a);
      a.click();
    });
    await page.waitForTimeout(300);
    expect(await page.evaluate('window.__handler')).toBeUndefined();
    expect(await page.evaluate('window.__url')).toBeUndefined();
    expect(violations.length).toBeGreaterThan(0);
    expect(dialogs).toEqual([]);
  });

  test('the page cannot be framed, and forms can only post to this origin', async ({ request }) => {
    const csp = (await request.get('/')).headers()['content-security-policy'] ?? '';
    const directives = Object.fromEntries(
      csp.split(';').map((d) => {
        const [name, ...values] = d.trim().split(/\s+/);
        return [name, values.join(' ')];
      }),
    );
    expect(directives['frame-ancestors']).toBe("'none'");
    expect(directives['form-action']).toBe("'self'");
    expect(directives['default-src']).toBe("'self'");
    expect(directives['connect-src']).toBe("'self'");
    expect(directives['script-src']).not.toMatch(/unsafe-inline|unsafe-eval|\*|https?:/);
  });

  // SEC-04 (fixed): the proxy matcher used to exclude every path that merely STARTED with "favicon.ico" (and
  // the "." was a wildcard), so these 404 pages were served with no security header at all. The exclusions
  // are exact now.
  test('SEC-04: not-found pages next to /favicon.ico carry the security headers', async ({
    request,
  }) => {
    const responses = [
      await request.get('/favicon.icoXYZ'),
      await request.get('/favicon.ico/x'),
      await request.get('/faviconXico'),
      await request.get('/_next/staticXYZ'),
      await request.get('/_next/image?url=%2F&w=64&q=75'),
    ];
    for (const res of responses) {
      for (const [name, value] of Object.entries(HEADERS)) {
        expect(res.headers()[name], `${res.status()} ${res.url()}`).toBe(value);
      }
      expect(res.status(), res.url()).toBe(404);
    }
  });

  // SEC-04, the TRACE half: Next.js builds a `Request` for the proxy and the runtime refuses the TRACE method
  // ("'TRACE' HTTP method is unsupported") BEFORE any of our code runs, so the answer is the framework's bare
  // 500. No matcher can exclude a method, so this cannot be fixed in this application; a reverse proxy or load
  // balancer in front of it must drop TRACE. Kept as an expected failure that documents the limit.
  test('SEC-04 (framework limit): an unsupported method (TRACE) is a 500 without the security headers', async ({
    request,
  }) => {
    test.fail();
    const res = await request.fetch('/api/me', { method: 'TRACE' });
    for (const [name, value] of Object.entries(HEADERS)) {
      expect(res.headers()[name], `${res.status()}`).toBe(value);
    }
    expect(res.status()).toBeLessThan(500);
  });
});

test.describe('3.9 and 3.14: the unused image optimizer endpoint', () => {
  test('it fetches nothing from other hosts (no SSRF to metadata or internal addresses)', async ({
    request,
  }) => {
    for (const url of [
      'http://169.254.169.254/latest/meta-data/',
      'http://127.0.0.1:5432/',
      'https://evil.example/x.png',
      '//evil.example/x.png',
      'file:///etc/passwd',
      `${stackInfo().issuer}/jwks`,
    ]) {
      const res = await request.get(`/_next/image?url=${encodeURIComponent(url)}&w=64&q=75`);
      // The optimizer is switched off (images.unoptimized), so the endpoint does not exist: 404 for every url.
      expect(res.status(), url).toBe(404);
    }
    // A backslash form is read as a path of this application, never as another host: plain 404.
    const local = await request.get(
      `/_next/image?url=${encodeURIComponent('/\\evil.example/x.png')}&w=64&q=75`,
    );
    expect(local.status()).toBe(404);
  });

  // SEC-01 (MEDIUM): /_next/image is enabled by default although the application has no optimised image.
  // For a relative `url` it makes an internal request to that path and, when the answer is not a success,
  // the framework prints "internal image response failed for <decoded path> <status>" to the server log
  // without neutralising CR or LF. Anyone, unauthenticated, can therefore append arbitrary lines to the
  // structured log, including a well-formed JSON request line with a user id of their choice.
  test('SEC-01: /_next/image does not relay requests to internal routes', async ({ request }) => {
    const res = await request.get(`/_next/image?url=${encodeURIComponent('/api/me')}&w=64&q=75`);
    // 401 is the status of /api/me itself, relayed: proof that the internal request was made.
    expect(res.status()).not.toBe(401);
    expect(res.status()).toBe(404);
  });

  test('SEC-01: an anonymous request cannot write a forged line into the server log', async () => {
    const server = path.resolve(
      import.meta.dirname,
      '../../apps/web/.next/standalone/apps/web/server.js',
    );
    // A port of its own, next to the stack's.
    const port = Number(process.env.E2E_WEB_PORT ?? '3100') + 91;
    const forged = JSON.stringify({
      level: 'info',
      ts: '2026-01-01T00:00:00.000Z',
      request_id: '00000000-0000-4000-8000-000000000000',
      user_id: '11111111-1111-4111-8111-111111111111',
      method: 'DELETE',
      route: '/api/agencies/:agencyId/members/:userId',
      status: 204,
      msg: 'request',
    });
    const child = spawn(process.execPath, [server], {
      cwd: path.dirname(server),
      env: {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'production',
        TT_ENV: 'production',
        PORT: String(port),
        HOSTNAME: '127.0.0.1',
        LOG_LEVEL: 'info',
        // Never connected to: the request below touches no route that needs the database.
        DATABASE_URL: 'postgres://tt_app_login:x@127.0.0.1:5432/texttorta?sslmode=verify-full',
        DATABASE_URL_SYSTEM:
          'postgres://tt_system_login:x@127.0.0.1:5432/texttorta?sslmode=verify-full',
        AUTH_ISSUER: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_AbC123xyz',
        AUTH_CLIENT_ID: 'client',
        AUTH_REDIRECT_URI: 'https://app.example.com/api/auth/callback',
        SESSION_SECRET: randomBytes(48).toString('base64'),
        APP_BASE_URL: 'https://app.example.com',
      },
    });
    let output = '';
    const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
    try {
      const ready = new Promise<void>((resolve, reject) => {
        const onData = (d: Buffer): void => {
          output += d.toString();
          if (output.includes('configuration valid')) resolve();
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
        child.on('exit', () => reject(new Error(`the server exited early: ${output}`)));
      });
      await ready;
      const target = `/no-such-page/\n${forged}\n`;
      const res = await fetch(
        `http://127.0.0.1:${port}/_next/image?url=${encodeURIComponent(target)}&w=64&q=75`,
      );
      await res.arrayBuffer();
      // Give the server a moment to flush what it logs about the request.
      await new Promise((resolve) => setTimeout(resolve, 500));
    } finally {
      child.kill('SIGTERM');
      await exited;
    }
    const lines = output.split('\n');
    // No line of the log may be exactly what the client supplied.
    expect(lines.filter((line) => line === forged)).toEqual([]);
  });
});

test.describe('D4: a body over the 32 KiB the framework buffers is 413, not 400', () => {
  test('declared (Content-Length) and chunked bodies past the limit answer 413 payload_too_large', async ({
    page,
  }) => {
    await signIn(page, USERS.authUser);
    const body = JSON.stringify({ name: 'x'.repeat(40_000) });
    const declared = await page.request.post('/api/agencies', {
      headers: { 'Content-Type': 'application/json' },
      data: body,
    });
    expect([declared.status(), (await declared.json()).error.code]).toEqual([
      413,
      'payload_too_large',
    ]);

    // The same body without a Content-Length (Transfer-Encoding: chunked), as an authenticated session.
    const { base } = stackInfo();
    const cookie = (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
    const chunked = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = http.request(
        `${base}/api/agencies`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
        },
        (res) => {
          let text = '';
          res.on('data', (d: Buffer) => (text += d.toString()));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
        },
      );
      req.on('error', reject);
      req.write(body.slice(0, 20_000));
      req.end(body.slice(20_000));
    });
    expect(chunked.status).toBe(413);
    expect(JSON.parse(chunked.text).error.code).toBe('payload_too_large');
  });
});
