import { describe, expect, it } from 'vitest';
import { isAllowedOrigin } from './csrf';
import { contentSecurityPolicy, securityHeaders } from './headers';

const BASE = 'https://app.example.com';
const req = (method: string, origin: string | null, referer: string | null = null) => ({
  method,
  origin,
  referer,
});

describe('origin check', () => {
  it('allows safe methods without any header', () => {
    for (const m of ['GET', 'HEAD', 'OPTIONS', 'get']) {
      expect(isAllowedOrigin(req(m, null), BASE)).toBe(true);
    }
  });

  it('allows an unsafe method with a matching Origin', () => {
    for (const m of ['POST', 'PATCH', 'DELETE', 'PUT']) {
      expect(isAllowedOrigin(req(m, BASE), BASE)).toBe(true);
    }
  });

  it.each([
    ['no Origin and no Referer', null, null],
    ['another origin', 'https://evil.example', null],
    ['Origin: null', 'null', null],
    ['a different scheme', 'http://app.example.com', null],
    ['a different port', 'https://app.example.com:8443', null],
    ['a sub-domain', 'https://evil.app.example.com', null],
    ['a look-alike prefix', 'https://app.example.com.evil.example', null],
    ['garbage', 'not a url', null],
    ['a good Referer but a bad Origin', 'https://evil.example', `${BASE}/team`],
    ['a bad Referer', null, 'https://evil.example/team'],
    ['Referer null', null, 'null'],
  ])('refuses an unsafe method with %s', (_, origin, referer) => {
    expect(isAllowedOrigin(req('POST', origin, referer), BASE)).toBe(false);
    expect(isAllowedOrigin(req('DELETE', origin, referer), BASE)).toBe(false);
  });

  it('falls back to the Referer origin when Origin is absent', () => {
    expect(isAllowedOrigin(req('POST', null, `${BASE}/team?x=1`), BASE)).toBe(true);
  });
});

describe('security headers', () => {
  it('sets the baseline on every response', () => {
    const h = securityHeaders({ production: true, nonce: 'abc' });
    expect(h['X-Content-Type-Options']).toBe('nosniff');
    expect(h['Referrer-Policy']).toBe('no-referrer');
    expect(h['X-Frame-Options']).toBe('DENY');
    expect(h['Strict-Transport-Security']).toContain('max-age=');
    expect(h['Content-Security-Policy']).toContain("frame-ancestors 'none'");
  });

  it('has no unsafe-eval in production and allows it only outside production', () => {
    const prod = contentSecurityPolicy({ production: true, nonce: 'abc' });
    expect(prod).not.toContain('unsafe-eval');
    expect(prod).toContain("'nonce-abc'");
    expect(prod).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(contentSecurityPolicy({ production: false, nonce: 'abc' })).toContain("'unsafe-eval'");
    expect(securityHeaders({ production: false })['Strict-Transport-Security']).toBeUndefined();
  });
});
