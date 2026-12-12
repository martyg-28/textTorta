import { SESSION_COOKIE, createSession } from '@texttorta/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeTeam, type Team } from '../../../packages/core/test/helpers';
import { call, errorOf, startHarness, type ApiHarness } from './harness';
import { authedRoutes } from './routes';

let h: ApiHarness;
let team: Team;
const NO_ID = '00000000-0000-4000-8000-000000000001';

beforeAll(async () => {
  h = await startHarness();
  team = await makeTeam(h.db, h.t.ownerUrl, 'authn');
});

afterAll(async () => {
  await h.close();
});

const routes = () =>
  authedRoutes({ agencyId: team.agencyId, userId: team.agent.userId, inviteId: NO_ID }).filter(
    // Signing out needs no session: it only clears cookies.
    (r) => r.name !== 'POST /api/auth/logout',
  );

/** Cookie header values that are not a valid session, with a label. */
function badSessions(): [string, string | undefined][] {
  const good = createSession(h.sessionSecret, team.owner.userId);
  const parts = good.split('.');
  const flipped = `${parts[0]}.${parts[1]}.${parts[2]}.${(parts[3] as string).replace(/^./, (c) => (c === 'A' ? 'B' : 'A'))}`;
  return [
    ['no cookie', undefined],
    ['an empty cookie', `${SESSION_COOKIE}=`],
    ['garbage', `${SESSION_COOKIE}=garbage`],
    ['an unsigned JWT with alg none', `${SESSION_COOKIE}=eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.`],
    ['a tampered session', `${SESSION_COOKIE}=${flipped}`],
    ['a truncated session', `${SESSION_COOKIE}=${good.slice(0, -6)}`],
    [
      'a session sealed with another secret',
      `${SESSION_COOKIE}=${createSession('q'.repeat(40), team.owner.userId)}`,
    ],
    [
      'an expired session',
      `${SESSION_COOKIE}=${createSession(h.sessionSecret, team.owner.userId, new Date(Date.now() - 9 * 3600 * 1000))}`,
    ],
    [
      'a session for a user that does not exist',
      `${SESSION_COOKIE}=${createSession(h.sessionSecret, NO_ID)}`,
    ],
    ['a session in another cookie name', `other=${good}`],
  ];
}

describe('B1: every authenticated route answers 401 and reveals nothing without a valid session', () => {
  it('covers every route', async () => {
    const reference = JSON.stringify({
      error: { code: 'unauthenticated', message: 'Authentication is required.' },
    });
    for (const r of routes()) {
      for (const [label, cookie] of badSessions()) {
        const res = await call(r.handler, r.path, {
          method: r.method,
          cookie,
          params: r.params,
          body: r.body,
        });
        expect(res.status, `${r.name} with ${label}`).toBe(401);
        // Identical body whatever was wrong, so nothing about users, agencies or cookies leaks.
        expect(res.text, `${r.name} with ${label}`).toBe(reference);
        expect(res.setCookies, `${r.name} with ${label}`).toEqual([]);
      }
    }
  });

  it('answers 401 before looking at the agency in the path', async () => {
    const exists = await call(routes()[4]?.handler, `/api/agencies/${team.agencyId}`, {
      params: { agencyId: team.agencyId },
    });
    const missing = await call(routes()[4]?.handler, `/api/agencies/${NO_ID}`, {
      params: { agencyId: NO_ID },
    });
    expect(exists.status).toBe(401);
    expect(exists.text).toBe(missing.text);
  });

  it('accepts a valid session (control)', async () => {
    const res = await call(routes()[0]?.handler, '/api/me', {
      cookie: h.cookieFor(team.owner.userId),
    });
    expect(res.status).toBe(200);
  });

  it('a session expires after 8 hours', async () => {
    const at = (hours: number) => new Date(Date.now() - hours * 3600 * 1000);
    const handler = routes()[0]?.handler;
    expect(
      (await call(handler, '/api/me', { cookie: h.cookieFor(team.owner.userId, at(7.9)) })).status,
    ).toBe(200);
    expect(
      (await call(handler, '/api/me', { cookie: h.cookieFor(team.owner.userId, at(8.1)) })).status,
    ).toBe(401);
  });

  it('errors are JSON with exactly { error: { code, message } } and no stack or SQL', async () => {
    const res = await call(routes()[0]?.handler, '/api/me', { cookie: 'tt_session=x' });
    expect(Object.keys(res.json as object)).toEqual(['error']);
    expect(Object.keys(errorOf(res)).sort()).toEqual(['code', 'message']);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
  });
});
