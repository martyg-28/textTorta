import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeTeam, type Team } from '../../../packages/core/test/helpers';
import { GET as callbackGet } from '../app/api/auth/callback/route';
import { GET as loginGet } from '../app/api/auth/login/route';
import { GET as meGet } from '../app/api/me/route';
import { POST as agenciesPost } from '../app/api/agencies/route';
import { call, cookiePair, startHarness, type ApiHarness } from './harness';

const USER = { sub: 'cookie-user-1', email: 'cookie.user@example.com', emailVerified: true };

describe('G3: Secure cookies are __Host- prefixed', () => {
  let h: ApiHarness;
  let team: Team;

  beforeAll(async () => {
    h = await startHarness({ secure: true, idp: true });
    team = await makeTeam(h.db, h.t.ownerUrl, 'host-prefix');
  });
  afterAll(async () => {
    await h.close();
  });

  it('names the three cookies with the prefix', () => {
    expect(h.names).toEqual({
      session: '__Host-tt_session',
      agency: '__Host-tt_agency',
      flow: '__Host-tt_oidc_flow',
    });
  });

  it('the sign-in flow cookie is __Host-tt_oidc_flow, Secure, HttpOnly, Path=/ and has no Domain', async () => {
    const login = await call(loginGet, '/api/auth/login', { base: h.baseUrl });
    expect(login.status).toBe(302);
    const [flow] = login.setCookies;
    expect(flow).toMatch(
      /^__Host-tt_oidc_flow=[A-Za-z0-9._~+/=-]+; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax; Secure$/,
    );
    expect(flow).not.toMatch(/domain/i);
  });

  it('the callback sets a __Host- session cookie and clears the prefixed flow and agency cookies', async () => {
    const result = await h.signIn(USER);
    expect(result.callback.status).toBe(302);
    expect(result.callback.headers.get('location')).toBe('/team');
    const cookies = result.callback.setCookies;
    const session = cookies.find((c) => c.startsWith('__Host-tt_session='));
    expect(session).toMatch(
      /^__Host-tt_session=[^;]+; Path=\/; Max-Age=28800; HttpOnly; SameSite=Lax; Secure$/,
    );
    expect(cookies.find((c) => c.startsWith('__Host-tt_oidc_flow=; Path=/;'))).toMatch(
      /Max-Age=0.*Secure/,
    );
    expect(cookies.find((c) => c.startsWith('__Host-tt_agency=; Path=/;'))).toMatch(
      /Max-Age=0.*Secure/,
    );
    for (const c of cookies) {
      expect(c, c).toMatch(/^__Host-/);
      expect(c, c).not.toMatch(/domain/i);
      expect(c, c).toContain('; Secure');
    }
    const me = await call(meGet, '/api/me', { base: h.baseUrl, cookie: result.cookie });
    expect(me.status).toBe(200);
  });

  it('a session cookie under the unprefixed name is not a session', async () => {
    const valid = h.cookieFor(team.owner.userId);
    const unprefixed = valid.replace('__Host-tt_session', 'tt_session');
    expect(unprefixed).not.toBe(valid);
    const res = await call(meGet, '/api/me', { base: h.baseUrl, cookie: unprefixed });
    expect(res.status).toBe(401);
    expect((await call(meGet, '/api/me', { base: h.baseUrl, cookie: valid })).status).toBe(200);
  });

  it('a planted unprefixed copy next to the real cookie does not matter, a second prefixed one is a 401', async () => {
    const valid = h.cookieFor(team.owner.userId);
    const me = (cookie: string) => call(meGet, '/api/me', { base: h.baseUrl, cookie });
    expect((await me(`tt_session=planted; ${valid}`)).status).toBe(200);
    expect((await me(`${valid}; ${valid}`)).status).toBe(401);
    expect((await me(`${valid}; __Host-tt_session=garbage`)).status).toBe(401);
    expect((await me(`__Host-tt_session=garbage; ${valid}`)).status).toBe(401);
    expect((await me(`${valid}; tt_session=a; tt_session=b`)).status).toBe(401);
  });
});

describe('G3: duplicate cookies are refused', () => {
  let h: ApiHarness;
  let team: Team;

  beforeAll(async () => {
    h = await startHarness({ idp: true });
    team = await makeTeam(h.db, h.t.ownerUrl, 'dup');
  });
  afterAll(async () => {
    await h.close();
  });

  it('keeps the plain names and the /api/auth flow path when cookies cannot be Secure', async () => {
    expect(h.names.session).toBe('tt_session');
    const login = await call(loginGet, '/api/auth/login');
    expect(login.setCookies[0]).toMatch(/^tt_oidc_flow=.*; Path=\/api\/auth; /);
    expect(login.setCookies[0]).not.toContain('Secure');
  });

  it.each([
    ['the same valid session twice', (c: string) => `${c}; ${c}`],
    ['a valid session and then a second, different value', (c: string) => `${c}; tt_session=x`],
    ['a bad value first and then the valid session', (c: string) => `tt_session=x; ${c}`],
    ['the agency cookie twice', (c: string) => `${c}; tt_agency=a; tt_agency=b`],
    ['the flow cookie twice', (c: string) => `${c}; tt_oidc_flow=a; tt_oidc_flow=b`],
  ])('answers 401 for %s', async (_, make) => {
    const valid = h.cookieFor(team.owner.userId);
    const refused = await call(meGet, '/api/me', { cookie: make(valid) });
    expect(refused.status).toBe(401);
    expect(refused.text).toBe(
      JSON.stringify({
        error: { code: 'unauthenticated', message: 'Authentication is required.' },
      }),
    );
    // Every authenticated route, not just this one.
    const post = await call(agenciesPost, '/api/agencies', {
      method: 'POST',
      cookie: make(valid),
      body: { name: 'Never Created' },
    });
    expect(post.status).toBe(401);
    expect((await call(meGet, '/api/me', { cookie: valid })).status).toBe(200);
  });

  it('cookies we do not use may repeat', async () => {
    const valid = h.cookieFor(team.owner.userId);
    expect((await call(meGet, '/api/me', { cookie: `${valid}; _x=1; _x=2` })).status).toBe(200);
  });

  it('the callback fails closed when the flow cookie is sent twice, and sets no session', async () => {
    const login = await call(loginGet, '/api/auth/login');
    const flow = cookiePair(login.setCookies[0] as string);
    const authorize = new URL(login.headers.get('location') as string);
    const code = (h.idp as NonNullable<typeof h.idp>).mint(
      USER,
      authorize.searchParams.get('nonce') ?? '',
    );
    const url = `/api/auth/callback?code=${code}&state=${encodeURIComponent(authorize.searchParams.get('state') ?? '')}`;
    const doubled = await call(callbackGet, url, { cookie: `${flow}; ${flow}` });
    expect(doubled.status).toBe(302);
    expect(doubled.headers.get('location')).toBe('/?error=signin_expired');
    expect(
      doubled.setCookies.some((c) => c.startsWith('tt_session=') && !/Max-Age=0/.test(c)),
    ).toBe(false);
    // The same request with the cookie once works (control).
    const single = await call(callbackGet, url, { cookie: flow });
    expect(single.status).toBe(302);
    expect(single.headers.get('location')).toBe('/');
  });

  it('starting sign-in fails closed when the flow cookie is already sent twice', async () => {
    const res = await call(loginGet, '/api/auth/login', {
      cookie: 'tt_oidc_flow=a; tt_oidc_flow=b',
    });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/?error=signin_failed');
    expect(res.setCookies).toEqual([]);
  });
});
