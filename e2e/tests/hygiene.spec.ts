import { expect, test } from '@playwright/test';

test.describe('G10: no avoidable 404s', () => {
  test('/favicon.ico is an icon with the fixed security headers', async ({ request }) => {
    const res = await request.get('/favicon.ico');
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toMatch(/^image\/(x-icon|vnd\.microsoft\.icon)/);
    expect(res.headers()['x-content-type-options']).toBe('nosniff');
    expect((await res.body()).subarray(0, 4)).toEqual(Buffer.from([0, 0, 1, 0]));
  });

  test('loading the landing page logs no failing response', async ({ page }) => {
    const failed: string[] = [];
    page.on('response', (r) => {
      if (r.status() >= 400) failed.push(`${r.status()} ${new URL(r.url()).pathname}`);
    });
    await page.goto('/');
    await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(failed).toEqual([]);
  });
});

test.describe('P1-11 and QA-04: API method errors and the probes, against the production build', () => {
  test('a wrong method is a JSON 405 with Allow and a request id; the framework default is gone', async ({
    request,
  }) => {
    for (const [method, url, allow] of [
      ['POST', '/api/me', 'GET, HEAD, OPTIONS'],
      ['DELETE', '/api/agencies', 'OPTIONS, POST'],
      ['PUT', '/api/health', 'GET, HEAD, OPTIONS'],
    ] as const) {
      const res = await request.fetch(url, { method, headers: { Origin: 'https://evil.example' } });
      expect(res.status(), `${method} ${url}`).toBe(405);
      expect(res.headers()['allow']).toBe(allow);
      expect(res.headers()['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(res.headers()['content-type']).toMatch(/application\/json/);
      expect(await res.json()).toEqual({
        error: { code: 'method_not_allowed', message: 'This method is not supported here.' },
      });
    }
  });

  test('/api/health is liveness and /api/ready is readiness with a working database', async ({
    request,
  }) => {
    const health = await request.get('/api/health');
    expect([health.status(), await health.json()]).toEqual([200, { status: 'ok' }]);
    const ready = await request.get('/api/ready');
    expect([ready.status(), await ready.json()]).toEqual([200, { status: 'ready' }]);
    expect(ready.headers()['cache-control']).toBe('no-store');
  });
});
