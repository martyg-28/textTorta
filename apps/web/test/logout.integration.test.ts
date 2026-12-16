import { readSession } from '@texttorta/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GET as meGet } from '../app/api/me/route';
import { POST as logoutPost } from '../app/api/auth/logout/route';
import { createFakeIdp } from './fake-idp';
import { call, startHarness, type ApiHarness } from './harness';

const USER = { sub: 'logout-user-1', email: 'logout.user@example.com', emailVerified: true };

describe('G2: sign-out revokes the session on every device', () => {
  let h: ApiHarness;

  beforeAll(async () => {
    h = await startHarness({ idp: true });
  });
  afterAll(async () => {
    await h.close();
  });

  const me = (cookie: string) => call(meGet, '/api/me', { cookie });

  it('after sign-out the old cookie gets 401 on /api/me, even when replayed from another device', async () => {
    const first = await h.signIn(USER);
    const second = await h.signIn(USER); // a second device with its own, still valid, cookie
    expect((await me(first.cookie)).status).toBe(200);
    expect((await me(second.cookie)).status).toBe(200);

    const out = await call(logoutPost, '/api/auth/logout', {
      method: 'POST',
      cookie: first.cookie,
    });
    expect(out.status).toBe(303);

    expect((await me(first.cookie)).status).toBe(401);
    expect((await me(second.cookie)).status).toBe(401);
  });

  it('a new sign-in works straight after sign-out, in the same second', async () => {
    const old = await h.signIn(USER);
    await call(logoutPost, '/api/auth/logout', { method: 'POST', cookie: old.cookie });
    const fresh = await h.signIn(USER);
    expect(fresh.cookie).not.toBe('');
    expect((await me(fresh.cookie)).status).toBe(200);
    expect((await me(old.cookie)).status).toBe(401);
  });

  it('SEC-03: the issue time of a new session is read from the database clock (the clock of the sign-out cut-off)', async () => {
    const signedIn = await h.signIn(USER);
    const value = signedIn.cookie
      .split('; ')
      .find((c) => c.startsWith(h.names.session))
      ?.split('=')[1];
    const session = readSession(value, [h.sessionSecret], new Date(Date.now() + 60_000));
    expect(session).not.toBeNull();
    const dbNow = await h.db.system.databaseTimeMs();
    expect(Math.abs(dbNow - (session as { issuedAtMs: number }).issuedAtMs)).toBeLessThan(10_000);
  });

  it('signing out is per user: another user keeps their session', async () => {
    const a = await h.signIn(USER);
    const b = await h.signIn({
      sub: 'logout-user-2',
      email: 'other.user@example.com',
      emailVerified: true,
    });
    await call(logoutPost, '/api/auth/logout', { method: 'POST', cookie: a.cookie });
    expect((await me(a.cookie)).status).toBe(401);
    expect((await me(b.cookie)).status).toBe(200);
  });

  it('a request with no valid session still signs out locally and revokes nothing', async () => {
    const live = await h.signIn(USER);
    const out = await call(logoutPost, '/api/auth/logout', { method: 'POST' });
    expect(out.status).toBe(303);
    expect(out.setCookies.every((c) => /Max-Age=0/.test(c))).toBe(true);
    expect((await me(live.cookie)).status).toBe(200);
  });

  it('every session cookie in a request with duplicates is ended', async () => {
    const a = await h.signIn(USER);
    const b = await h.signIn(USER);
    const both = `${a.cookie}; ${b.cookie}`;
    await call(logoutPost, '/api/auth/logout', { method: 'POST', cookie: both });
    expect((await me(a.cookie)).status).toBe(401);
    expect((await me(b.cookie)).status).toBe(401);
  });

  it('a database failure during sign-out is an error, not a silent success', async () => {
    const live = await h.signIn(USER);
    const original = h.app.db.system.revokeSessions;
    h.app.db.system.revokeSessions = () => Promise.reject(new Error('db down'));
    try {
      const out = await call(logoutPost, '/api/auth/logout', {
        method: 'POST',
        cookie: live.cookie,
      });
      expect(out.status).toBe(500);
      expect(out.setCookies).toEqual([]);
    } finally {
      h.app.db.system.revokeSessions = original;
    }
    expect((await me(live.cookie)).status).toBe(200);
  });
});

describe('G2: where sign-out sends the browser', () => {
  const post = (h: ApiHarness) =>
    call(logoutPost, '/api/auth/logout', {
      method: 'POST',
      base: h.baseUrl,
      headers: { accept: 'application/json' },
    });

  it('AUTH_LOGOUT_URL wins: client_id and logout_uri=APP_BASE_URL, even over an advertised endpoint', async () => {
    const idp = await createFakeIdp({ endSessionEndpoint: 'https://idp.example.test/end' });
    const h = await startHarness({
      idp,
      env: { AUTH_LOGOUT_URL: 'https://pool.auth.example.test/logout' },
    });
    try {
      const res = await post(h);
      expect(res.status).toBe(200);
      const target = new URL((res.json as { redirectTo: string }).redirectTo);
      expect(target.origin + target.pathname).toBe('https://pool.auth.example.test/logout');
      expect(target.searchParams.get('client_id')).toBe(idp.clientId);
      expect(target.searchParams.get('logout_uri')).toBe('http://127.0.0.1:3100');
    } finally {
      await h.close();
    }
  });

  it('without AUTH_LOGOUT_URL the advertised end_session_endpoint is used', async () => {
    const h = await startHarness({
      idp: await createFakeIdp({ endSessionEndpoint: 'https://idp.example.test/end' }),
    });
    try {
      const target = new URL(((await post(h)).json as { redirectTo: string }).redirectTo);
      expect(target.origin + target.pathname).toBe('https://idp.example.test/end');
    } finally {
      await h.close();
    }
  });

  it('with neither, sign-out is local only', async () => {
    const h = await startHarness({ idp: true });
    try {
      expect((await post(h)).json).toEqual({ redirectTo: '/' });
    } finally {
      await h.close();
    }
  });
});
