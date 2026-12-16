import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ALL_COOKIE_NAMES, cookieNames, parseCookies, serializeCookie } from './auth/cookies';
import { isAllowedOrigin } from './auth/csrf';
import { contentSecurityPolicy, securityHeaders } from './auth/headers';
import { safeReturnPath } from './auth/redirect';
import { open, seal } from './auth/sealed';
import {
  FLOW_TTL_SECONDS,
  SESSION_TTL_SECONDS,
  createFlow,
  createSession,
  pkceChallenge,
  readFlow,
  readSession,
  safeEqual,
} from './auth/session';
import { errorFields, maskPhone } from './logger/fields';
import { redactPhones } from './logger/redact';
import { sanitizeFields, sanitizeMessage } from './logger/sanitize';
import { ACTIONS, ROLES, can } from './rbac';
import { generateInviteToken, hashInviteToken } from './services';
import { hasNoBidiControls, isCleanText } from './text';

// Fixed seed: a failure reproduces on every machine and every run.
const CFG = { seed: 20260101, numRuns: 300 } as const;
/** Independent oracle for well-formed UTF-16: encodeURIComponent throws on a lone surrogate. */
const wellFormed = (s: string): boolean => {
  try {
    encodeURIComponent(s);
    return true;
  } catch {
    return false;
  }
};
const SECRET = 'p'.repeat(43);
const T0 = new Date('2026-03-08T07:30:00.000Z'); // the US spring-forward instant, UTC

describe('seal / open (AES-256-GCM cookie sealing)', () => {
  const payload = fc.dictionary(
    fc.string({ maxLength: 8 }).filter((k) => k !== '__proto__'),
    fc.oneof(fc.string({ maxLength: 40 }), fc.integer(), fc.boolean(), fc.constant(null)),
    { maxKeys: 6 },
  );

  it('round-trips any JSON object for the same secret and purpose', () => {
    fc.assert(
      fc.property(payload, fc.string({ minLength: 1, maxLength: 12 }), (p, purpose) => {
        expect(open(seal(p, SECRET, purpose), SECRET, purpose)).toEqual(p);
      }),
      CFG,
    );
  });

  it('never opens under another purpose or another secret', () => {
    fc.assert(
      fc.property(payload, (p) => {
        const sealed = seal(p, SECRET, 'session');
        expect(open(sealed, SECRET, 'oidc-flow')).toBeNull();
        expect(open(sealed, 'q'.repeat(43), 'session')).toBeNull();
        expect(open(sealed, ['q'.repeat(43), 'r'.repeat(43)], 'session')).toBeNull();
        expect(open(sealed, ['q'.repeat(43), SECRET], 'session')).toEqual(p);
      }),
      CFG,
    );
  });

  it('rejects every single-character mutation of a sealed value', () => {
    const sealed = seal({ uid: 'x' }, SECRET, 'session');
    fc.assert(
      fc.property(fc.nat({ max: sealed.length - 1 }), fc.constantFrom(...'AZaz09-_.'), (i, ch) => {
        fc.pre(sealed[i] !== ch);
        const mutated = sealed.slice(0, i) + ch + sealed.slice(i + 1);
        expect(open(mutated, SECRET, 'session')).toBeNull();
      }),
      CFG,
    );
  });

  it('returns null, never throws, for arbitrary strings', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 5000 }), (s) => {
        expect(open(s, SECRET, 'session')).toBeNull();
      }),
      CFG,
    );
  });

  it('refuses values over 4096 characters and wrong versions', () => {
    const sealed = seal({ a: 1 }, SECRET, 'session');
    expect(open(sealed + 'A'.repeat(4096), SECRET, 'session')).toBeNull();
    expect(open(sealed.replace(/^v1/, 'v2'), SECRET, 'session')).toBeNull();
    expect(open('', SECRET, 'session')).toBeNull();
    expect(open(sealed, [], 'session')).toBeNull();
  });

  it('rejects sealed arrays and scalars as payloads', () => {
    // seal() accepts only objects by type, but a forged-then-sealed array must still not open as an object.
    const arr = seal([1, 2] as unknown as Record<string, unknown>, SECRET, 'session');
    expect(open(arr, SECRET, 'session')).toBeNull();
  });
});

describe('session: expiry boundaries and clock skew', () => {
  const uid = randomUUID();
  const at = (ms: number): Date => new Date(T0.getTime() + ms);

  it('is valid one second before expiry and invalid exactly at expiry', () => {
    const cookie = createSession(SECRET, uid, T0);
    const ttl = SESSION_TTL_SECONDS * 1000;
    expect(readSession(cookie, SECRET, at(ttl - 1000))).not.toBeNull();
    expect(readSession(cookie, SECRET, at(ttl - 1))).not.toBeNull();
    expect(readSession(cookie, SECRET, at(ttl))).toBeNull();
    expect(readSession(cookie, SECRET, at(ttl + 1))).toBeNull();
  });

  it('has a fixed TTL of exactly 8 hours with no sliding renewal', () => {
    expect(SESSION_TTL_SECONDS).toBe(28_800);
    const s = readSession(createSession(SECRET, uid, T0), SECRET, T0);
    expect(s?.expiresAt).toBe(Math.floor(T0.getTime() / 1000) + 28_800);
    expect(s?.issuedAtMs).toBe(T0.getTime());
  });

  it('tolerates a verifier clock up to 60 s behind the issuer and refuses more (clock skew)', () => {
    const cookie = createSession(SECRET, uid, T0);
    expect(readSession(cookie, SECRET, at(-60_000))).not.toBeNull();
    expect(readSession(cookie, SECRET, at(-61_000))).toBeNull();
  });

  it('is unaffected by the DST instant: expiry is an absolute duration', () => {
    const springForward = new Date('2026-03-08T10:00:00Z');
    const cookie = createSession(SECRET, uid, springForward);
    expect(
      readSession(cookie, SECRET, new Date(springForward.getTime() + 28_799_000)),
    ).not.toBeNull();
    expect(readSession(cookie, SECRET, new Date(springForward.getTime() + 28_800_000))).toBeNull();
  });

  it('survives the leap day and the year boundary', () => {
    for (const iso of ['2028-02-29T23:59:59Z', '2026-12-31T20:00:00Z']) {
      const issued = new Date(iso);
      const cookie = createSession(SECRET, uid, issued);
      expect(readSession(cookie, SECRET, new Date(issued.getTime() + 3600_000))).not.toBeNull();
      expect(readSession(cookie, SECRET, new Date(issued.getTime() + 28_800_000))).toBeNull();
    }
  });

  it('rejects a forged session whose TTL exceeds 8 hours, a non-uuid user and non-integer times', () => {
    const iat = Math.floor(T0.getTime() / 1000);
    const forged = (p: Record<string, unknown>): string => seal(p, SECRET, 'session');
    expect(readSession(forged({ uid, iat, exp: iat + 28_801 }), SECRET, T0)).toBeNull();
    expect(readSession(forged({ uid, iat, exp: iat + 28_800 }), SECRET, T0)).not.toBeNull();
    expect(readSession(forged({ uid: 'nope', iat, exp: iat + 10 }), SECRET, T0)).toBeNull();
    expect(readSession(forged({ uid, iat: iat + 0.5, exp: iat + 10 }), SECRET, T0)).toBeNull();
    expect(readSession(forged({ uid, iat: String(iat), exp: iat + 10 }), SECRET, T0)).toBeNull();
    expect(readSession(forged({ iat, exp: iat + 10 }), SECRET, T0)).toBeNull();
  });

  it('ignores an inconsistent iatMs and falls back to iat * 1000', () => {
    const iat = Math.floor(T0.getTime() / 1000);
    const s = readSession(
      seal({ uid, iat, iatMs: T0.getTime() + 5000, exp: iat + 100 }, SECRET, 'session'),
      SECRET,
      T0,
    );
    expect(s?.issuedAtMs).toBe(iat * 1000);
  });

  it('lower-cases the user id and treats undefined and empty cookies as no session', () => {
    const upper = randomUUID().toUpperCase();
    expect(readSession(createSession(SECRET, upper, T0), SECRET, T0)?.userId).toBe(
      upper.toLowerCase(),
    );
    expect(readSession(undefined, SECRET, T0)).toBeNull();
    expect(readSession('', SECRET, T0)).toBeNull();
  });

  it('property: valid exactly while now is in [iat - 60 s, exp)', () => {
    const cookie = createSession(SECRET, uid, T0);
    fc.assert(
      fc.property(fc.integer({ min: -200, max: 30_000 }), (deltaSeconds) => {
        const ok = readSession(cookie, SECRET, at(deltaSeconds * 1000)) !== null;
        expect(ok).toBe(deltaSeconds >= -60 && deltaSeconds < SESSION_TTL_SECONDS);
      }),
      CFG,
    );
  });

  it('a session sealed as a flow (or the reverse) is refused', () => {
    const flow = createFlow(
      SECRET,
      { state: 's', nonce: 'n', codeVerifier: 'v', returnTo: '/' },
      T0,
    );
    expect(readSession(flow, SECRET, T0)).toBeNull();
    expect(readFlow(createSession(SECRET, uid, T0), SECRET, T0)).toBeNull();
  });
});

describe('sign-in flow state', () => {
  const flow = { state: 's', nonce: 'n', codeVerifier: 'v', returnTo: '/team' };

  it('expires exactly 10 minutes after creation', () => {
    const cookie = createFlow(SECRET, flow, T0);
    const edge = FLOW_TTL_SECONDS * 1000;
    expect(readFlow(cookie, SECRET, new Date(T0.getTime() + edge - 1000))).toEqual(flow);
    expect(readFlow(cookie, SECRET, new Date(T0.getTime() + edge))).toBeNull();
  });

  it('sanitises a tampered returnTo even when it was sealed with the right key', () => {
    const exp = Math.floor(T0.getTime() / 1000) + 100;
    const sealed = seal({ ...flow, returnTo: '//evil.example', exp }, SECRET, 'oidc-flow');
    expect(readFlow(sealed, SECRET, T0)?.returnTo).toBe('/');
  });

  it('refuses a flow with a non-string field', () => {
    const exp = Math.floor(T0.getTime() / 1000) + 100;
    expect(readFlow(seal({ ...flow, state: 5, exp }, SECRET, 'oidc-flow'), SECRET, T0)).toBeNull();
    expect(readFlow(undefined, SECRET, T0)).toBeNull();
  });

  it('pkceChallenge matches the RFC 7636 appendix B vector', () => {
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });
});

describe('safeEqual', () => {
  it('agrees with === for any pair of strings', () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (a, b) => {
        expect(safeEqual(a, b)).toBe(a === b);
      }),
      CFG,
    );
  });
});

describe('safeReturnPath', () => {
  it('property: the result is always a same-origin path (starts with a single "/", no control chars)', () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.string(), fc.webUrl(), fc.constantFrom('/', '//x', '/\\x', '/a/../../b')),
        (v) => {
          const out = safeReturnPath(v);
          expect(out.startsWith('/')).toBe(true);
          expect(out.startsWith('//')).toBe(false);
          expect(
            [...out].some((ch) => ch.charCodeAt(0) <= 0x1f || ch === '\u007f' || ch === '\\'),
          ).toBe(false);
          expect(new URL(out, 'http://app.invalid').origin).toBe('http://app.invalid');
        },
      ),
      CFG,
    );
  });

  it('is idempotent', () => {
    fc.assert(
      fc.property(fc.string(), (v) => {
        const once = safeReturnPath(v);
        expect(safeReturnPath(once)).toBe(once);
      }),
      CFG,
    );
  });

  it.each([
    ['https://evil.example/', '/'],
    ['//evil.example', '/'],
    ['/\\evil.example', '/'],
    ['/\t/evil.example', '/'],
    ['javascript:alert(1)', '/'],
    ['/%2F/evil.example', '/%2F/evil.example'],
    ['/a/../../evil', '/evil'],
    ['/team?x=1#h', '/team?x=1#h'],
  ])('%j -> %j', (input, expected) => {
    expect(safeReturnPath(input)).toBe(expected);
  });

  it('rejects non-strings, empty strings and values over 512 characters; honours the fallback', () => {
    for (const v of [undefined, null, 5, {}, [], ''])
      expect(safeReturnPath(v, '/home')).toBe('/home');
    expect(safeReturnPath('/' + 'a'.repeat(511))).toHaveLength(512);
    expect(safeReturnPath('/' + 'a'.repeat(512), '/f')).toBe('/f');
  });
});

describe('isAllowedOrigin (CSRF)', () => {
  const APP = 'https://app.example.test';
  const req = (method: string, origin: string | null, referer: string | null) => ({
    method,
    origin,
    referer,
  });

  it('safe methods are never checked, in any letter case', () => {
    for (const m of ['GET', 'head', 'Options'])
      expect(isAllowedOrigin(req(m, 'https://evil.test', null), APP)).toBe(true);
  });

  it('unsafe methods need the exact origin; Referer is only a fallback when Origin is absent', () => {
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(isAllowedOrigin(req(m, APP, null), APP)).toBe(true);
      expect(isAllowedOrigin(req(m, null, `${APP}/team`), APP)).toBe(true);
      expect(isAllowedOrigin(req(m, null, null), APP)).toBe(false);
      expect(isAllowedOrigin(req(m, 'null', null), APP)).toBe(false);
      expect(isAllowedOrigin(req(m, 'https://evil.test', `${APP}/x`), APP)).toBe(false);
      expect(isAllowedOrigin(req(m, 'http://app.example.test', null), APP)).toBe(false); // scheme
      expect(isAllowedOrigin(req(m, 'https://app.example.test:8443', null), APP)).toBe(false); // port
      expect(isAllowedOrigin(req(m, 'https://app.example.test.evil.test', null), APP)).toBe(false);
      expect(isAllowedOrigin(req(m, 'https://sub.app.example.test', null), APP)).toBe(false);
    }
  });

  it('refuses when the configured base URL is unparseable (fail closed)', () => {
    expect(isAllowedOrigin(req('POST', APP, null), 'not a url')).toBe(false);
  });

  it('property: an unsafe request whose Origin is a different host is never allowed', () => {
    fc.assert(
      fc.property(fc.webUrl(), (origin) => {
        fc.pre(new URL(origin).origin !== APP);
        expect(isAllowedOrigin(req('POST', origin, `${APP}/`), APP)).toBe(false);
      }),
      CFG,
    );
  });
});

describe('cookies', () => {
  it('property: any serialised cookie is a single header line with the mandatory attributes', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9_-]{1,20}$/).filter((n) => !n.startsWith('__Host-')),
        fc.stringMatching(/^[A-Za-z0-9._~+/=-]{0,60}$/),
        fc.integer({ min: -10, max: 1_000_000 }),
        fc.boolean(),
        (name, value, maxAge, secure) => {
          const c = serializeCookie(name, value, { maxAge, path: '/', secure });
          expect(c).not.toMatch(/[\r\n]/);
          expect(c).toContain('HttpOnly');
          expect(c).toContain('SameSite=Lax');
          expect(c.includes('; Secure')).toBe(secure);
          expect(c).toContain(`Max-Age=${Math.max(0, maxAge)}`);
          expect(c.includes('Expires=')).toBe(maxAge <= 0);
        },
      ),
      CFG,
    );
  });

  it('refuses injection: separators, CR/LF, spaces, empty name, non-prefixed secure __Host-', () => {
    const o = { maxAge: 1, path: '/', secure: true };
    for (const v of ['a;b', 'a\r\nSet-Cookie: x=y', 'a b', 'a,b', '"q"', 'é']) {
      expect(() => serializeCookie('n', v, o)).toThrow(TypeError);
    }
    for (const n of ['', 'a b', 'a;b', 'a=b', 'é'])
      expect(() => serializeCookie(n, 'v', o)).toThrow(TypeError);
    expect(() => serializeCookie('__Host-x', 'v', { ...o, secure: false })).toThrow(TypeError);
    expect(() => serializeCookie('__Host-x', 'v', { ...o, path: '/api' })).toThrow(TypeError);
    expect(() => serializeCookie('__Host-x', 'v', o)).not.toThrow();
  });

  it('cookie names: prefixed iff secure, and ALL_COOKIE_NAMES lists both sets', () => {
    expect(cookieNames(true).session.startsWith('__Host-')).toBe(true);
    expect(cookieNames(false).session.startsWith('__Host-')).toBe(false);
    expect(ALL_COOKIE_NAMES).toHaveLength(6);
  });

  it('parseCookies: duplicates fail closed, oversize header is empty, junk does not throw', () => {
    const jar = parseCookies('a=1; a=2; b=3; junk; =x');
    expect(jar.get('a')).toBeUndefined();
    expect(jar.all('a')).toEqual(['1', '2']);
    expect(jar.get('b')).toBe('3');
    expect(jar.hasDuplicate(['a'])).toBe(true);
    expect(jar.hasDuplicate(['b'])).toBe(false);
    expect(parseCookies('a=' + 'x'.repeat(8200)).size).toBe(0);
    expect(parseCookies(null).size).toBe(0);
    expect(parseCookies(undefined).size).toBe(0);
    expect(parseCookies('a=b=c').get('a')).toBe('b=c');
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (s) => {
        parseCookies(s);
      }),
      CFG,
    );
  });
});

describe('security headers', () => {
  it('the CSP never contains unsafe-eval or wildcards in production and always denies framing', () => {
    const prod = contentSecurityPolicy({ production: true, nonce: 'abc' });
    expect(prod).not.toContain('unsafe-eval');
    expect(prod).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(prod).not.toMatch(/\*/);
    expect(prod).toContain("frame-ancestors 'none'");
    expect(prod).toContain("object-src 'none'");
    expect(prod).toContain("'nonce-abc'");
    expect(contentSecurityPolicy({ production: false })).toContain("'unsafe-eval'");
    expect(contentSecurityPolicy({ production: true })).not.toContain('nonce-');
  });

  it('HSTS only in production', () => {
    expect(securityHeaders({ production: true })['Strict-Transport-Security']).toMatch(
      /max-age=\d{8}/,
    );
    expect(securityHeaders({ production: false })['Strict-Transport-Security']).toBeUndefined();
  });
});

describe('text validators', () => {
  it('property: isCleanText agrees with a reference (well-formed UTF-16 and no NUL)', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 60 }), (s) => {
        expect(isCleanText(s)).toBe(!s.includes('\u0000') && wellFormed(s));
      }),
      { ...CFG, numRuns: 1000 },
    );
  });

  it('boundary cases', () => {
    expect(isCleanText('')).toBe(true);
    expect(isCleanText('\u{1F600}')).toBe(true);
    expect(isCleanText('\ud83d')).toBe(false);
    expect(isCleanText('\ude00')).toBe(false);
    expect(isCleanText('\ude00\ud83d')).toBe(false);
    expect(isCleanText('a\u0000')).toBe(false);
  });

  it('hasNoBidiControls refuses exactly U+202A-202E and U+2066-2069', () => {
    for (let cp = 0x2000; cp <= 0x206f; cp++) {
      const bidi = (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069);
      expect(hasNoBidiControls(`a${String.fromCodePoint(cp)}b`), cp.toString(16)).toBe(!bidi);
    }
  });
});

describe('rbac.can', () => {
  it('property: denies every unknown role or action, never throws', () => {
    fc.assert(
      fc.property(fc.anything(), fc.anything(), (role, action) => {
        const allowed = can(role as never, action as never);
        if (
          !(ROLES as readonly unknown[]).includes(role) ||
          !(ACTIONS as readonly unknown[]).includes(action)
        ) {
          expect(allowed).toBe(false);
        }
      }),
      CFG,
    );
  });

  it('prototype-chain names are not actions', () => {
    for (const a of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      expect(can('owner', a as never)).toBe(false);
    }
  });

  it('property: roles are monotone: whatever an agent may do an admin may, and an owner may do all an admin may', () => {
    for (const a of ACTIONS) {
      if (can('agent', a)) expect(can('admin', a)).toBe(true);
      if (can('admin', a)) expect(can('owner', a)).toBe(true);
    }
  });
});

describe('invite tokens', () => {
  it('generates 43-char base64url tokens, unique across 2000 draws, with 32-byte hashes', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const t = generateInviteToken();
      expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
      seen.add(t);
    }
    expect(seen.size).toBe(2000);
    expect(hashInviteToken('x')).toHaveLength(32);
  });

  it('property: the hash is deterministic and different inputs hash differently', () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (a, b) => {
        expect(hashInviteToken(a).equals(hashInviteToken(a))).toBe(true);
        if (a !== b) expect(hashInviteToken(a).equals(hashInviteToken(b))).toBe(false);
      }),
      CFG,
    );
  });
});

describe('log sanitiser', () => {
  it('property: maskPhone leaves at most the last 4 digits and is idempotent', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^\+?[0-9 ().-]{0,24}$/), (p) => {
        const m = maskPhone(p);
        expect((m.match(/\d/g) ?? []).length).toBeLessThanOrEqual(4);
        expect(maskPhone(m)).toBe(m);
      }),
      CFG,
    );
  });

  it('property: no 10..15-digit E.164 number survives redactPhones, in any surrounding text', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-zA-Z ,:=]{0,12}$/),
        fc.stringMatching(/^[2-9][0-9]{9,14}$/),
        fc.stringMatching(/^[a-zA-Z ,:=]{0,12}$/),
        fc.boolean(),
        (pre, digits, post, plus) => {
          const num = `${plus ? '+' : ''}${digits}`;
          const out = redactPhones(`${pre} ${num} ${post}`);
          expect(out).not.toContain(digits);
          expect(out).toContain(`***${digits.slice(-4)}`);
        },
      ),
      CFG,
    );
  });

  it('property: redactPhones is idempotent and never throws on arbitrary text', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (s) => {
        const once = redactPhones(s);
        expect(redactPhones(once)).toBe(once);
      }),
      { ...CFG, numRuns: 600 },
    );
  });

  // P2-003 (fixed): full-width digits used to slip past the pattern; the text is normalised (NFKC) first.
  it('P2-003: masks a phone number written with full-width digits', () => {
    const out = redactPhones('call \uff14\uff11\uff15\uff15\uff15\uff15\uff10\uff11\uff12\uff13');
    expect(out).not.toContain('\uff10\uff11\uff12\uff13');
    expect(out).toBe('call ***0123');
  });

  it('P2-003: also masks a +-prefixed full-width number, circled digits, and keyed full-width values', () => {
    expect(
      redactPhones('\uff0b\uff11\uff14\uff11\uff15\uff15\uff15\uff15\uff10\uff11\uff12\uff13'),
    ).toBe('***0123');
    expect(redactPhones('x 415555\u2460\u2461\u2462\u2463 y')).toBe('x ***1234 y');
    // A phone under a key is no longer masked in place: only allowlisted keys reach a line, and a phone can
    // only be logged as `phone_masked`, built by maskPhone (which normalises the same way).
    const fullWidth = '\uff14\uff11\uff15\uff15\uff15\uff15\uff10\uff11\uff12\uff13';
    expect(JSON.stringify(sanitizeFields({ to: fullWidth }))).not.toMatch(/[0-9\uff10-\uff19]{4}/);
    expect(sanitizeFields({ phone_masked: maskPhone(fullWidth) })).toEqual({
      phone_masked: '***0123',
    });
  });

  it('leaves UUIDs, ISO timestamps and 13-digit epoch milliseconds untouched', () => {
    const id = randomUUID();
    const s = `id ${id} at 2026-03-08T07:30:00.123Z ms 1772955000123`;
    expect(redactPhones(s)).toBe(s);
  });

  it('sanitiser: message bodies and phone-keyed values never reach a line, at any depth', () => {
    const out = JSON.stringify(
      sanitizeFields({
        a: { b: [{ body: 'hello secret', to: '+14155550123', n: 14155550123, when: new Date(0) }] },
        body: 'hello secret',
        to: '+14155550123',
      }),
    );
    expect(out).not.toContain('hello secret');
    expect(out).not.toContain('4155550123');
    expect(sanitizeMessage('call +1 (415) 555-0123 now')).toBe('call ***0123 now');
  });

  it('sanitiser: survives deeply nested structures and never logs the text of an error or its cause', () => {
    let deep: Record<string, unknown> = { v: 'end' };
    for (let i = 0; i < 30; i++) deep = { n: deep };
    expect(JSON.stringify(sanitizeFields(deep))).not.toContain('end');
    const err = new Error('failed for +14155550123', { cause: new Error('inner +14155550199') });
    const out = JSON.stringify(sanitizeFields(errorFields(err)));
    expect(out).not.toContain('4155550123');
    expect(out).not.toContain('4155550199');
    expect(out).not.toContain('failed for');
  });
});

describe('mutation-driven additions (each pins a boundary Stryker showed untested)', () => {
  it('sealed value length limit: the largest value under 4096 characters opens, the first over 4096 does not', () => {
    // 4096 itself is unreachable (an unpadded base64url body is never 4053 characters), so probe both sides.
    let largestOk = '';
    let firstOver = '';
    for (let n = 0; n < 4000 && firstOver === ''; n++) {
      const v = seal({ p: 'x'.repeat(n) }, SECRET, 'session');
      if (v.length <= 4096) largestOk = v;
      else firstOver = v;
    }
    expect(largestOk.length).toBeGreaterThan(4090);
    expect(open(largestOk, SECRET, 'session')).not.toBeNull();
    expect(firstOver.length).toBeGreaterThan(4096);
    expect(open(firstOver, SECRET, 'session')).toBeNull(); // authentic, but over the limit
  });

  it('a truncated authentication tag is refused (a short GCM tag would make forgery feasible)', () => {
    const [v, iv, body, tag] = seal({ uid: 'x' }, SECRET, 'session').split('.') as [
      string,
      string,
      string,
      string,
    ];
    const raw = Buffer.from(tag, 'base64url');
    for (const keep of [0, 1, 4, 8, 12, 15]) {
      const shortTag = raw.subarray(0, keep).toString('base64url');
      expect(
        open([v, iv, body, shortTag].join('.'), SECRET, 'session'),
        `tag of ${keep} bytes`,
      ).toBeNull();
    }
  });

  it('only the canonical base64url spelling opens: spare bits in the last tag/body character are refused', () => {
    const [v, iv, body, tag] = seal({ uid: 'x' }, SECRET, 'session').split('.') as [
      string,
      string,
      string,
      string,
    ];
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    for (const [index, part] of [
      [3, tag],
      [2, body],
    ] as const) {
      let opening = 0;
      for (const ch of alphabet) {
        const parts = [v, iv, body, tag];
        parts[index] = part.slice(0, -1) + ch;
        if (open(parts.join('.'), SECRET, 'session') !== null) opening++;
      }
      expect(opening, `part ${index}`).toBe(1); // only the genuine character
    }
  });

  it('a different version prefix is refused even when the rest is authentic', () => {
    const sealed = seal({ uid: 'x' }, SECRET, 'session');
    for (const prefix of ['v0', 'v2', 'V1', ''])
      expect(open(sealed.replace(/^v1/, prefix), SECRET, 'session')).toBeNull();
  });

  it('a payload that is a scalar, null or string is refused', () => {
    for (const payload of [1, 'x', null, true]) {
      expect(
        open(
          seal(payload as unknown as Record<string, unknown>, SECRET, 'session'),
          SECRET,
          'session',
        ),
      ).toBeNull();
    }
  });

  it('isCleanText: surrogate range edges (U+D800..U+DBFF high, U+DC00..U+DFFF low, U+E000 is not a low surrogate)', () => {
    expect(isCleanText('\ud800\udc00')).toBe(true);
    expect(isCleanText('\udbff\udfff')).toBe(true);
    expect(isCleanText('\ud800\ue000')).toBe(false); // high surrogate followed by a BMP character above the low range
    expect(isCleanText('\ud800\udbff')).toBe(false); // high followed by high
    expect(isCleanText('\udfff')).toBe(false); // last low surrogate, alone
    expect(isCleanText('\udc00')).toBe(false); // first low surrogate, alone
    expect(isCleanText('\ue000')).toBe(true);
    expect(isCleanText('\ud7ff')).toBe(true);
  });

  it('safeReturnPath: control characters, DEL and backslash are refused anywhere, including the query', () => {
    expect(safeReturnPath('/a\u0001b')).toBe('/');
    expect(safeReturnPath('/a\u001fb')).toBe('/');
    expect(safeReturnPath('/a\u007fb')).toBe('/');
    expect(safeReturnPath('/a?x=\\y')).toBe('/');
    expect(safeReturnPath('/a b')).toBe('/a%20b'); // space (0x20) is not a control character here
  });

  it('safeReturnPath: a path that normalises to "//host" is refused', () => {
    for (const v of ['/a/..//evil.example', '/.//evil.example', '/a/../..//evil.example']) {
      expect(safeReturnPath(v), v).toBe('/');
    }
  });

  it('isAllowedOrigin: an unparseable configured base never matches an unparseable Origin (null !== allowed)', () => {
    expect(isAllowedOrigin({ method: 'POST', origin: 'garbage', referer: null }, 'not a url')).toBe(
      false,
    );
    expect(isAllowedOrigin({ method: 'POST', origin: null, referer: 'garbage' }, 'not a url')).toBe(
      false,
    );
    expect(isAllowedOrigin({ method: 'POST', origin: 'null', referer: null }, 'null')).toBe(false);
  });

  it('readFlow: every field must be a string and exp a number', () => {
    const exp = Math.floor(T0.getTime() / 1000) + 100;
    const base = { state: 's', nonce: 'n', codeVerifier: 'v', returnTo: '/', exp };
    expect(readFlow(seal(base, SECRET, 'oidc-flow'), SECRET, T0)).not.toBeNull();
    for (const bad of [
      { state: 1 },
      { nonce: 1 },
      { codeVerifier: 1 },
      { returnTo: 1 },
      { exp: '9999999999' },
      { exp: undefined },
    ]) {
      expect(
        readFlow(seal({ ...base, ...bad }, SECRET, 'oidc-flow'), SECRET, T0),
        JSON.stringify(bad),
      ).toBeNull();
    }
  });

  it('readSession: iatMs equal to the coarse iat is honoured; a string or fractional iatMs is not', () => {
    const uid = randomUUID();
    const iat = Math.floor(T0.getTime() / 1000);
    const read = (iatMs: unknown): number | undefined =>
      readSession(seal({ uid, iat, iatMs, exp: iat + 100 }, SECRET, 'session'), SECRET, T0)
        ?.issuedAtMs;
    expect(read(iat * 1000 + 999)).toBe(iat * 1000 + 999);
    expect(read(iat * 1000 + 1000)).toBe(iat * 1000);
    expect(read(String(iat * 1000 + 5))).toBe(iat * 1000);
    expect(read(iat * 1000 + 0.5)).toBe(iat * 1000);
    expect(read(undefined)).toBe(iat * 1000);
  });
});
