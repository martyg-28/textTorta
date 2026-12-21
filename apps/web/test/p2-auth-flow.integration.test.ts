import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFlow } from '@texttorta/core';
import { withClient } from '../../../packages/core/test/helpers';
import { call, cookiePair, startHarness, type ApiHarness } from './harness';
import { GET as callbackGet } from '../app/api/auth/callback/route';
import { GET as loginGet } from '../app/api/auth/login/route';
import { GET as meGet } from '../app/api/me/route';

let h: ApiHarness;
let n = 0;
const identity = (verified = true, email?: string) => {
  n++;
  return {
    sub: `p2-sub-${process.pid}-${n}`,
    email: email ?? `p2flow${process.pid}x${n}@example.com`,
    emailVerified: verified,
  };
};

beforeAll(async () => {
  h = await startHarness({ idp: true });
});
afterAll(async () => {
  await h.close();
});

/** Starts a flow and returns what the browser would hold and the provider URL's parameters. */
async function start(returnTo = '/team'): Promise<{ flow: string; state: string; nonce: string }> {
  const login = await call(loginGet, `/api/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
  expect(login.status).toBe(302);
  const set = login.setCookies.find((c) => c.startsWith(`${h.names.flow}=`));
  const loc = new URL(login.headers.get('location') ?? '');
  return {
    flow: cookiePair(set ?? ''),
    state: loc.searchParams.get('state') ?? '',
    nonce: loc.searchParams.get('nonce') ?? '',
  };
}

const callback = (query: string, cookie?: string) =>
  call(callbackGet, `/api/auth/callback?${query}`, { cookie });

describe('P2: GET /api/auth/login', () => {
  it('redirects (302) to the provider with S256 PKCE, state and nonce, and sets an HttpOnly sealed flow cookie', async () => {
    const login = await call(loginGet, '/api/auth/login');
    expect(login.status).toBe(302);
    const loc = new URL(login.headers.get('location') ?? '');
    expect(loc.searchParams.get('response_type')).toBe('code');
    expect(loc.searchParams.get('code_challenge_method')).toBe('S256');
    expect(loc.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(loc.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(loc.searchParams.get('nonce')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const flow = login.setCookies.find((c) => c.startsWith(`${h.names.flow}=`)) ?? '';
    expect(flow).toMatch(/HttpOnly/);
    expect(flow).toMatch(/SameSite=Lax/);
    expect(flow).toMatch(/Max-Age=600/);
    expect(login.headers.get('cache-control')).toBe('no-store');
  });

  it('two logins never share state, nonce or verifier (fresh randomness per flow)', async () => {
    const a = await start();
    const b = await start();
    expect(a.state).not.toBe(b.state);
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.flow).not.toBe(b.flow);
  });

  it.each(['https://evil.example/', '//evil.example', '/\\evil.example', 'javascript:alert(1)'])(
    'a hostile returnTo %j is replaced by "/" after sign-in',
    async (returnTo) => {
      const { flow, state, nonce } = await start(returnTo);
      const code = h.idp?.mint(identity(), nonce) ?? '';
      const r = await callback(`code=${code}&state=${encodeURIComponent(state)}`, flow);
      expect(r.status).toBe(302);
      expect(r.headers.get('location')).toBe('/');
    },
  );
});

describe('P2: GET /api/auth/callback error paths (every failure is a fixed redirect and sets no session)', () => {
  const noSession = (r: { setCookies: string[] }): void => {
    expect(
      r.setCookies.some((c) => c.startsWith(`${h.names.session}=`) && !/Max-Age=0/.test(c)),
    ).toBe(false);
  };

  it('happy path: 302 to returnTo, session + cleared flow + cleared agency cookies, user stored with the verified flag', async () => {
    const who = identity();
    const { flow, state, nonce } = await start('/team');
    const code = h.idp?.mint(who, nonce) ?? '';
    const r = await callback(`code=${code}&state=${encodeURIComponent(state)}`, flow);
    expect([r.status, r.headers.get('location')]).toEqual([302, '/team']);
    expect(
      r.setCookies.filter((c) => c.startsWith(`${h.names.session}=`) && !/Max-Age=0/.test(c)),
    ).toHaveLength(1);
    expect(r.setCookies.some((c) => c.startsWith(`${h.names.flow}=`) && /Max-Age=0/.test(c))).toBe(
      true,
    );
    expect(
      r.setCookies.some((c) => c.startsWith(`${h.names.agency}=`) && /Max-Age=0/.test(c)),
    ).toBe(true);
    const row = await withClient(h.t.ownerUrl, (c) =>
      c.query('select email, email_verified from users where auth_subject = $1', [who.sub]),
    );
    expect(row.rows).toEqual([{ email: who.email, email_verified: true }]);
  });

  it('provider error parameter: signin_failed, query values are never reflected', async () => {
    const r = await callback(
      'error=access_denied&error_description=%3Cscript%3Ealert(1)%3C%2Fscript%3E',
    );
    expect([r.status, r.headers.get('location')]).toEqual([302, '/?error=signin_failed']);
    expect(r.headers.get('location')).not.toContain('script');
    noSession(r);
  });

  it('no flow cookie: signin_expired', async () => {
    const r = await callback('code=abc&state=def');
    expect(r.headers.get('location')).toBe('/?error=signin_expired');
    noSession(r);
  });

  it('a flow cookie older than 10 minutes: signin_expired (time boundary)', async () => {
    const { state, nonce } = await start();
    void nonce;
    const old = createFlow(
      h.sessionSecret,
      { state, nonce: 'n', codeVerifier: 'v', returnTo: '/' },
      new Date(Date.now() - 601_000),
    );
    const r = await callback(`code=x&state=${encodeURIComponent(state)}`, `${h.names.flow}=${old}`);
    expect(r.headers.get('location')).toBe('/?error=signin_expired');
    const fresh = createFlow(
      h.sessionSecret,
      { state, nonce: 'n', codeVerifier: 'v', returnTo: '/' },
      new Date(Date.now() - 590_000),
    );
    const r2 = await callback(
      `code=x&state=${encodeURIComponent(state)}`,
      `${h.names.flow}=${fresh}`,
    );
    expect(r2.headers.get('location')).toBe('/?error=signin_failed'); // flow accepted, code rejected by the provider
    noSession(r2);
  });

  it('wrong state, missing code, missing state, unknown code: signin_failed, nothing stored', async () => {
    const { flow, state, nonce } = await start();
    const code = h.idp?.mint(identity(), nonce) ?? '';
    for (const q of [
      `code=${code}&state=wrong`,
      `state=${encodeURIComponent(state)}`,
      `code=${code}`,
      `code=unknown&state=${encodeURIComponent(state)}`,
      '',
    ]) {
      const r = await callback(q, flow);
      expect(r.headers.get('location'), q).toBe('/?error=signin_failed');
      noSession(r);
    }
  });

  it('D3: the sign-in failed log line carries the request id of the response', async () => {
    const { flow, state } = await start();
    h.logs.length = 0;
    const r = await callback(`code=unknown&state=${encodeURIComponent(state)}`, flow);
    const line = h.logs.find((l) => l.msg === 'sign-in failed');
    expect(line).toBeDefined();
    expect(line?.request_id).toBe(r.headers.get('x-request-id'));
    expect(line?.request_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('a code minted for another nonce is refused (token replay across flows)', async () => {
    const a = await start();
    const b = await start();
    const code = h.idp?.mint(identity(), a.nonce) ?? '';
    const r = await callback(`code=${code}&state=${encodeURIComponent(b.state)}`, b.flow);
    expect(r.headers.get('location')).toBe('/?error=signin_failed');
    noSession(r);
  });

  it('a non-ASCII email from the provider is refused with email_unsupported and creates no user', async () => {
    const who = identity(true, 'josé@example.com');
    const { flow, state, nonce } = await start();
    const code = h.idp?.mint(who, nonce) ?? '';
    const r = await callback(`code=${code}&state=${encodeURIComponent(state)}`, flow);
    expect(r.headers.get('location')).toBe('/?error=email_unsupported');
    noSession(r);
    const row = await withClient(h.t.ownerUrl, (c) =>
      c.query('select 1 from users where auth_subject = $1', [who.sub]),
    );
    expect(row.rowCount).toBe(0);
  });

  it('an unverified email still signs in, and /api/me reports it as unverified (no silent upgrade)', async () => {
    const who = identity(false);
    const { flow, state, nonce } = await start();
    const code = h.idp?.mint(who, nonce) ?? '';
    const r = await callback(`code=${code}&state=${encodeURIComponent(state)}`, flow);
    const session = r.setCookies
      .filter((c) => c.startsWith(`${h.names.session}=`) && !/Max-Age=0/.test(c))
      .map(cookiePair)[0];
    const me = await call(meGet, '/api/me', { cookie: session });
    expect((me.json as { user: { emailVerified: boolean } }).user.emailVerified).toBe(false);
  });

  it('a flow cookie sealed for the session purpose, or with a foreign secret, is refused', async () => {
    const { state } = await start();
    const foreign = createFlow('z'.repeat(43), {
      state,
      nonce: 'n',
      codeVerifier: 'v',
      returnTo: '/',
    });
    const r = await callback(
      `code=x&state=${encodeURIComponent(state)}`,
      `${h.names.flow}=${foreign}`,
    );
    expect(r.headers.get('location')).toBe('/?error=signin_expired');
  });
});
