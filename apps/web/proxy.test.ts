import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config, proxy } from './proxy';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('proxy security headers', () => {
  it('sets the headers on every response, with a fresh nonce each time', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const a = proxy(new NextRequest('http://127.0.0.1:3000/team'));
    const b = proxy(new NextRequest('http://127.0.0.1:3000/api/me'));
    const csp = a.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/);
    expect(a.headers.get('x-content-type-options')).toBe('nosniff');
    expect(a.headers.get('referrer-policy')).toBe('no-referrer');
    expect(a.headers.get('x-frame-options')).toBe('DENY');
    expect(b.headers.get('content-security-policy')).not.toBe(csp);
  });

  it('allows unsafe-eval outside production only (the development server needs it)', () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('TT_ENV', 'development');
    expect(
      proxy(new NextRequest('http://127.0.0.1:3000/')).headers.get('content-security-policy'),
    ).toContain('unsafe-eval');
  });

  it('passes the nonce to the page through the request headers', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const res = proxy(new NextRequest('http://127.0.0.1:3000/'));
    const forwarded = res.headers.get('x-middleware-request-content-security-policy') ?? '';
    const nonce = /'nonce-([^']+)'/.exec(forwarded)?.[1];
    expect(nonce).toBeDefined();
    expect(res.headers.get('content-security-policy')).toContain(`'nonce-${nonce}'`);
  });

  it('H6: every /api response is no-store, pages are left alone', () => {
    vi.stubEnv('NODE_ENV', 'production');
    for (const path of ['/api/health', '/api/me', '/api/nothing-here', '/api']) {
      expect(
        proxy(new NextRequest(`http://127.0.0.1:3000${path}`)).headers.get('cache-control'),
      ).toBe('no-store');
    }
    expect(
      proxy(new NextRequest('http://127.0.0.1:3000/team')).headers.get('cache-control'),
    ).toBeNull();
  });
});

describe('H1: a path that cannot be decoded is a 400 from the proxy, with the headers', () => {
  const BAD = [
    '/api/agencies/%zz',
    '/api/agencies/%ED%A0%80/members',
    '/invite/%zz',
    '/api/agencies/00000000-0000-4000-8000-000000000000/members/%zz',
    '/api/agencies/00000000-0000-4000-8000-000000000000/invites/%E0%A4%A',
    '/api/agencies/%00',
    '/team/%',
  ];

  it.each(BAD)(
    'answers 400 JSON for %s when it is under /api, a plain page otherwise',
    async (path) => {
      vi.stubEnv('NODE_ENV', 'production');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const res = proxy(new NextRequest(`http://127.0.0.1:3000${path}`));
      expect(res.status).toBe(400);
      expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
      if (path.startsWith('/api/')) {
        expect(res.headers.get('content-type')).toMatch(/application\/json/);
        expect(await res.json()).toEqual({
          error: { code: 'invalid_input', message: 'The request is invalid.' },
        });
      } else {
        expect(res.headers.get('content-type')).toMatch(/text\/plain/);
        expect(await res.text()).toBe('Bad Request\n');
      }
      // Exactly one structured line, and never the path itself.
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0]?.[0]);
      expect(JSON.parse(line)).toMatchObject({ level: 'warn', status: 400, method: 'GET' });
      expect(line).not.toContain('agencies');
      expect(line).not.toContain('invite');
      warn.mockRestore();
    },
  );

  it('lets well-formed paths through, encoded or not', () => {
    vi.stubEnv('NODE_ENV', 'production');
    for (const path of [
      '/api/agencies/abc',
      '/invite/a%20b',
      '/invite/%E2%82%AC',
      '/api/me?x=%zz',
    ]) {
      expect(proxy(new NextRequest(`http://127.0.0.1:3000${path}`)).status, path).toBe(200);
    }
  });
});

describe('SEC-04: the matcher excludes exactly the static files and the favicon', () => {
  // Next.js anchors the pattern; the same here.
  const matcher = new RegExp(`^${config.matcher[0] as string}$`);
  const covered = (path: string): boolean => matcher.test(path);

  it('skips /favicon.ico and /_next/static/<file> only', () => {
    expect(covered('/favicon.ico')).toBe(false);
    expect(covered('/_next/static/chunks/app.js')).toBe(false);
    expect(covered('/_next/static/media/font.woff2')).toBe(false);
  });

  it.each([
    '/favicon.icoXYZ',
    '/favicon.ico/x',
    '/faviconXico',
    '/favicon.ico.map',
    '/favicon',
    '/_next/staticXYZ',
    '/_next/static',
    '/_next/image',
    '/_next/image/x',
    '/_next/data/x.json',
    '/_nextXstatic/x',
    '/',
    '/team',
    '/api/me',
    '/api/nothing',
    '/no-such-page',
  ])('runs the proxy (and so sets the security headers) for %s', (path) => {
    expect(covered(path)).toBe(true);
  });
});

describe('D4: a declared body over the 16 KiB the API reads is a 413 from the proxy', () => {
  const post = (path: string, headers: Record<string, string>, method = 'POST'): NextRequest =>
    new NextRequest(`http://127.0.0.1:3000${path}`, { method, headers });

  it('answers 413 payload_too_large with the security headers, a request id and a log line', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      for (const length of ['16385', '40000', '99999999999']) {
        const res = proxy(post('/api/agencies', { 'content-length': length }));
        expect(res.status, length).toBe(413);
        expect(await res.json()).toEqual({
          error: { code: 'payload_too_large', message: 'The request is too large.' },
        });
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(res.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
      }
      const line = JSON.parse(String(warn.mock.calls[0]?.[0])) as Record<string, unknown>;
      expect(line).toMatchObject({ status: 413, error_code: 'payload_too_large' });
      expect(line.request_id).toBeDefined();
    } finally {
      warn.mockRestore();
    }
  });

  it('lets 16 KiB, no length, a bad length, GET and non-API requests through', () => {
    for (const request of [
      post('/api/agencies', { 'content-length': '16384' }),
      post('/api/agencies', {}),
      post('/api/agencies', { 'content-length': 'abc' }),
      post('/api/agencies', { 'content-length': '40000' }, 'GET'),
      post('/team', { 'content-length': '40000' }),
    ]) {
      const res = proxy(request);
      expect(res.status).toBe(200);
    }
  });
});
