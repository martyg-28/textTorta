import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { proxy } from './proxy';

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
