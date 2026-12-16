import { describe, expect, it } from 'vitest';
import { clearCookie, cookieNames, flowCookiePath, parseCookies, serializeCookie } from './cookies';
import { safeReturnPath } from './redirect';
import { open, seal } from './sealed';
import {
  FLOW_TTL_SECONDS,
  SESSION_TTL_SECONDS,
  createFlow,
  createSession,
  pkceChallenge,
  readFlow,
  readSession,
} from './session';

const SECRET = 'a'.repeat(32);
const OTHER_SECRET = 'b'.repeat(32);
const USER = '3f1c1a52-8f1e-4a40-9a54-0d2f0c1a9b11';
const T0 = new Date('2026-01-01T00:00:00Z');
const after = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);

describe('the future-issue limit of readSession', () => {
  const ahead = createSession(SECRET, USER, after(300)); // issued 5 minutes after the reading clock

  it('defaults to 60 seconds', () => {
    expect(readSession(ahead, SECRET, T0)).toBeNull();
    expect(readSession(createSession(SECRET, USER, after(59)), SECRET, T0)?.userId).toBe(USER);
  });

  it('accepts what the caller allows (a database clock running ahead) and still refuses beyond it', () => {
    expect(readSession(ahead, SECRET, T0, 600)?.userId).toBe(USER);
    expect(readSession(createSession(SECRET, USER, after(601)), SECRET, T0, 600)).toBeNull();
  });
});

describe('G11: secret rotation', () => {
  it('opens a session sealed with the previous secret, but only when it is listed', () => {
    const old = createSession(OTHER_SECRET, USER, T0);
    expect(readSession(old, SECRET, after(5))).toBeNull();
    expect(readSession(old, [SECRET, OTHER_SECRET], after(5))?.userId).toBe(USER);
  });

  it('a value sealed with the current secret opens whichever position it is in', () => {
    const fresh = createSession(SECRET, USER, T0);
    expect(readSession(fresh, [SECRET, OTHER_SECRET], after(5))?.userId).toBe(USER);
    expect(readSession(fresh, [OTHER_SECRET, SECRET], after(5))?.userId).toBe(USER);
  });

  it('a value sealed with a third secret never opens', () => {
    const stray = createSession('c'.repeat(40), USER, T0);
    expect(readSession(stray, [SECRET, OTHER_SECRET], after(5))).toBeNull();
  });

  it('the sign-in flow cookie rotates the same way', () => {
    const flow = { state: 's', nonce: 'n', codeVerifier: 'v', returnTo: '/team' };
    const old = createFlow(OTHER_SECRET, flow, T0);
    expect(readFlow(old, SECRET, after(5))).toBeNull();
    expect(readFlow(old, [SECRET, OTHER_SECRET], after(5))).toEqual(flow);
  });
});

describe('session cookie', () => {
  it('round-trips the user id and an 8 hour expiry, and holds nothing else', () => {
    const value = createSession(SECRET, USER, T0);
    const session = readSession(value, SECRET, after(10));
    expect(session).toEqual({
      userId: USER,
      issuedAtMs: T0.getTime(),
      expiresAt: T0.getTime() / 1000 + 8 * 3600,
    });
    expect(SESSION_TTL_SECONDS).toBe(28_800);
    const payload = open(value, SECRET, 'session');
    expect(Object.keys(payload ?? {}).sort()).toEqual(['exp', 'iat', 'iatMs', 'uid']);
    expect(value).not.toContain(USER);
  });

  it('is expired exactly at 8 hours', () => {
    const value = createSession(SECRET, USER, T0);
    expect(readSession(value, SECRET, after(SESSION_TTL_SECONDS - 1))).not.toBeNull();
    expect(readSession(value, SECRET, after(SESSION_TTL_SECONDS))).toBeNull();
    expect(readSession(value, SECRET, after(SESSION_TTL_SECONDS + 3600))).toBeNull();
  });

  it('rejects a value sealed with another secret', () => {
    expect(readSession(createSession(OTHER_SECRET, USER, T0), SECRET, T0)).toBeNull();
  });

  it('rejects any single-character change anywhere in the value', () => {
    const value = createSession(SECRET, USER, T0);
    for (let i = 0; i < value.length; i++) {
      const c = value[i] as string;
      if (c === '.') continue;
      const swapped = c === 'A' ? 'B' : 'A';
      const tampered = value.slice(0, i) + swapped + value.slice(i + 1);
      // The last base64url character of a part carries unused bits, so a change there can decode equal.
      if (tampered === value) continue;
      expect(readSession(tampered, SECRET, T0), `index ${i}`).toBeNull();
    }
  });

  it.each([
    ['empty', ''],
    ['undefined', undefined],
    ['garbage', 'not-a-session'],
    ['a JWT shape', 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.'],
    ['wrong version', 'v2.a.b.c'],
    ['too long', 'v1.' + 'a'.repeat(5000)],
    ['truncated', createSession(SECRET, USER, T0).slice(0, -4)],
  ])('rejects %s', (_, value) => {
    expect(readSession(value, SECRET, T0)).toBeNull();
  });

  it('rejects a payload with a bad shape even when correctly sealed', () => {
    const iat = T0.getTime() / 1000;
    for (const payload of [
      { uid: 'not-a-uuid', iat, exp: iat + 100 },
      { uid: USER, iat, exp: 'soon' },
      { uid: USER, iat },
      { uid: USER, iat, exp: iat + SESSION_TTL_SECONDS + 1 },
      { uid: USER, iat: iat + 3600, exp: iat + 3700 },
      { uid: USER, iat, exp: iat + 1.5 },
    ]) {
      expect(
        readSession(seal(payload, SECRET, 'session'), SECRET, T0),
        JSON.stringify(payload),
      ).toBeNull();
    }
  });

  it('cannot be opened as a sign-in flow, nor a flow as a session', () => {
    const session = createSession(SECRET, USER, T0);
    expect(readFlow(session, SECRET, T0)).toBeNull();
    const flow = createFlow(
      SECRET,
      { state: 's', nonce: 'n', codeVerifier: 'v', returnTo: '/team' },
      T0,
    );
    expect(readSession(flow, SECRET, T0)).toBeNull();
  });
});

describe('sign-in flow cookie', () => {
  const flow = { state: 'st', nonce: 'no', codeVerifier: 'cv', returnTo: '/team' };

  it('round-trips and expires after 10 minutes', () => {
    const value = createFlow(SECRET, flow, T0);
    expect(readFlow(value, SECRET, after(5))).toEqual(flow);
    expect(readFlow(value, SECRET, after(FLOW_TTL_SECONDS))).toBeNull();
  });

  it('re-validates the return path when read', () => {
    const value = createFlow(SECRET, { ...flow, returnTo: 'https://evil.example/' }, T0);
    expect(readFlow(value, SECRET, T0)?.returnTo).toBe('/');
  });

  it('rejects tampering and another secret', () => {
    const value = createFlow(SECRET, flow, T0);
    expect(readFlow(value + 'x', SECRET, T0)).toBeNull();
    expect(readFlow(value, OTHER_SECRET, T0)).toBeNull();
    expect(readFlow(undefined, SECRET, T0)).toBeNull();
  });

  it('computes the RFC 7636 S256 challenge', () => {
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });
});

describe('return path validation', () => {
  it.each(['/', '/team', '/invite/abc_DEF-123', '/team?x=1#top', '/a/b/c'])('keeps %s', (path) => {
    expect(safeReturnPath(path)).toBe(path);
  });

  it.each([
    'https://evil.example/',
    'http://evil.example',
    '//evil.example',
    '//evil.example/path',
    '///evil.example',
    '/\\evil.example',
    '\\\\evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    '\t//evil.example',
    'javascript:alert(1)',
    'data:text/html,x',
    'evil.example',
    'team',
    '',
    ' /team',
    '/team\r\nSet-Cookie: x=1',
    '/%2F/evil.example/../..',
    '/a/../../evil',
    '/' + 'a'.repeat(600),
  ])('replaces %j with the fallback or a same-origin path', (path) => {
    const result = safeReturnPath(path);
    expect(result.startsWith('/')).toBe(true);
    expect(result.startsWith('//')).toBe(false);
    expect(result).not.toContain('\\');
    expect(new URL(result, 'https://app.example.com').origin).toBe('https://app.example.com');
  });

  it.each([
    'https://evil.example/',
    '//evil.example',
    '/\\evil.example',
    '/\t/evil.example',
    '',
    'javascript:alert(1)',
  ])('returns exactly the fallback for %j', (path) => {
    expect(safeReturnPath(path)).toBe('/');
    expect(safeReturnPath(path, '/team')).toBe('/team');
  });

  it('rejects non-strings', () => {
    for (const v of [undefined, null, 5, {}, ['/team']]) expect(safeReturnPath(v)).toBe('/');
  });
});

describe('cookie serialisation', () => {
  it('is httpOnly, SameSite=Lax, Path=/ and Secure when asked', () => {
    const header = serializeCookie('tt_session', 'abc.def', {
      maxAge: 100,
      path: '/',
      secure: true,
    });
    expect(header).toBe('tt_session=abc.def; Path=/; Max-Age=100; HttpOnly; SameSite=Lax; Secure');
    expect(
      serializeCookie('tt_session', 'abc', { maxAge: 100, path: '/', secure: false }),
    ).not.toContain('Secure');
  });

  it('clears with Max-Age=0 and an epoch Expires', () => {
    const header = clearCookie('tt_session', '/', true);
    expect(header).toContain('Max-Age=0');
    expect(header).toContain('Expires=Thu, 01 Jan 1970');
    expect(header).toContain('HttpOnly');
  });

  it('refuses names and values that could inject attributes', () => {
    for (const value of ['a;b', 'a b', 'a\r\nSet-Cookie: x=1', 'a,b', '"a"']) {
      expect(() => serializeCookie('n', value, { maxAge: 1, path: '/', secure: true })).toThrow();
    }
    expect(() => serializeCookie('n;m', 'v', { maxAge: 1, path: '/', secure: true })).toThrow();
  });

  it('parses a Cookie header; a name sent more than once has no value (it is ambiguous)', () => {
    const jar = parseCookies('a=1; b=two; a=3; junk; =x');
    expect(jar.get('a')).toBeUndefined();
    expect(jar.all('a')).toEqual(['1', '3']);
    expect(jar.get('b')).toBe('two');
    expect(jar.size).toBe(2);
    expect(parseCookies(null).size).toBe(0);
    expect(parseCookies('a=' + 'x'.repeat(9000)).size).toBe(0);
  });
});

describe('error guards across module copies', () => {
  it('recognise an AuthError created by another copy of the class', async () => {
    const { AuthError, isAuthError } = await import('./errors');
    class AuthError2 extends Error {
      readonly code = 'invalid_token';
      constructor() {
        super('invalid_token');
        this.name = 'AuthError';
      }
    }
    expect(isAuthError(new AuthError('invalid_token'))).toBe(true);
    expect(isAuthError(new AuthError2())).toBe(true);
    expect(isAuthError(new Error('AuthError'))).toBe(false);
    expect(isAuthError({ name: 'AuthError', code: 'invalid_token' })).toBe(false);
  });
});

describe('G3: __Host- cookie names', () => {
  it('uses the prefix exactly when the cookies are Secure', () => {
    expect(cookieNames(true)).toEqual({
      session: '__Host-tt_session',
      agency: '__Host-tt_agency',
      flow: '__Host-tt_oidc_flow',
    });
    expect(cookieNames(false)).toEqual({
      session: 'tt_session',
      agency: 'tt_agency',
      flow: 'tt_oidc_flow',
    });
  });

  it('puts the flow cookie at Path=/ when it is prefixed, and under /api/auth otherwise', () => {
    expect(flowCookiePath(true)).toBe('/');
    expect(flowCookiePath(false)).toBe('/api/auth');
  });

  it('refuses to serialise a __Host- cookie that is not Secure with Path=/', () => {
    const ok = { maxAge: 10, path: '/', secure: true };
    expect(serializeCookie('__Host-tt_session', 'v', ok)).toBe(
      '__Host-tt_session=v; Path=/; Max-Age=10; HttpOnly; SameSite=Lax; Secure',
    );
    expect(() => serializeCookie('__Host-tt_session', 'v', { ...ok, secure: false })).toThrow();
    expect(() =>
      serializeCookie('__Host-tt_oidc_flow', 'v', { ...ok, path: '/api/auth' }),
    ).toThrow();
    expect(() => clearCookie('__Host-tt_session', '/api', true)).toThrow();
    expect(clearCookie('__Host-tt_session', '/', true)).toContain('Max-Age=0');
  });

  it('sets no Domain attribute on any cookie', () => {
    for (const secure of [true, false]) {
      expect(
        serializeCookie(cookieNames(secure).session, 'v', { maxAge: 1, path: '/', secure }),
      ).not.toMatch(/domain/i);
    }
  });

  it('a duplicated name hides its value, and hasDuplicate names the problem', () => {
    const jar = parseCookies('__Host-tt_session=a; other=1; __Host-tt_session=b');
    expect(jar.get('__Host-tt_session')).toBeUndefined();
    expect(jar.hasDuplicate()).toBe(true);
    expect(parseCookies('__Host-tt_session=a; other=1; other=2').hasDuplicate()).toBe(false);
    expect(parseCookies('tt_agency=a; tt_agency=a').hasDuplicate()).toBe(true);
    expect(parseCookies('tt_oidc_flow=a; tt_oidc_flow=b').hasDuplicate()).toBe(true);
  });
});

describe('G2: the session carries a millisecond issue time', () => {
  const secret = 'k'.repeat(10) + 'Zx9Qw2Lm5Rt8Vb3Nc6Hd1Jf4Ga7Se0Yu'.repeat(2);
  const uid = '11111111-1111-4111-8111-111111111111';

  it('createSession seals iatMs and readSession returns it', () => {
    const now = new Date('2026-01-01T00:00:00.789Z');
    const session = readSession(createSession(secret, uid, now), secret, now);
    expect(session?.issuedAtMs).toBe(now.getTime());
  });

  it('a session sealed without iatMs falls back to the whole second', () => {
    const now = new Date('2026-01-01T00:00:10.000Z');
    const iat = Math.floor(now.getTime() / 1000);
    const legacy = seal({ uid, iat, exp: iat + SESSION_TTL_SECONDS }, secret, 'session');
    expect(readSession(legacy, secret, now)?.issuedAtMs).toBe(iat * 1000);
  });

  it('an iatMs that disagrees with iat is not trusted', () => {
    const now = new Date('2026-01-01T00:00:10.000Z');
    const iat = Math.floor(now.getTime() / 1000);
    const lying = seal(
      { uid, iat, iatMs: now.getTime() + 5000, exp: iat + SESSION_TTL_SECONDS },
      secret,
      'session',
    );
    expect(readSession(lying, secret, now)?.issuedAtMs).toBe(iat * 1000);
  });
});
