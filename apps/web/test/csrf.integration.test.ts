import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeTeam, type Team, withClient } from '../../../packages/core/test/helpers';
import { call, errorOf, startHarness, type ApiHarness } from './harness';
import { authedRoutes } from './routes';

let h: ApiHarness;
let team: Team;

beforeAll(async () => {
  h = await startHarness();
  team = await makeTeam(h.db, h.t.ownerUrl, 'csrf');
});

afterAll(async () => {
  await h.close();
});

const BAD_ORIGINS: [string, { origin?: string | null; referer?: string }][] = [
  ['no Origin and no Referer', { origin: null }],
  ['a foreign Origin', { origin: 'https://evil.example' }],
  ['Origin: null', { origin: 'null' }],
  ['a different port', { origin: 'http://127.0.0.1:3101' }],
  ['a different scheme', { origin: 'https://127.0.0.1:3100' }],
  ['a look-alike host', { origin: 'http://127.0.0.1.evil.example:3100' }],
  ['a foreign Referer and no Origin', { origin: null, referer: 'https://evil.example/team' }],
  [
    'a good Referer behind a foreign Origin',
    { origin: 'https://evil.example', referer: 'http://127.0.0.1:3100/team' },
  ],
];

describe('B6: state-changing requests need an Origin (or Referer) matching APP_BASE_URL', () => {
  const unsafe = () =>
    authedRoutes({
      agencyId: team.agencyId,
      userId: team.agent.userId,
      inviteId: team.agencyId,
    }).filter((r) => r.method !== 'GET');

  it.each(BAD_ORIGINS)(
    'refuses every state-changing route with %s, with a valid session',
    async (_, o) => {
      for (const r of unsafe()) {
        const res = await call(r.handler, r.path, {
          method: r.method,
          cookie: h.cookieFor(team.owner.userId),
          params: r.params,
          body: r.body,
          ...o,
        });
        expect(res.status, r.name).toBe(403);
        expect(errorOf(res).code, r.name).toBe('csrf_rejected');
        expect(res.setCookies, r.name).toEqual([]);
      }
      // Nothing happened: the agent is still a member, the name is unchanged, no invite exists.
      const state = await withClient(h.t.ownerUrl, async (c) => ({
        members: (
          await c.query('select 1 from memberships where agency_id = $1 and status = $2', [
            team.agencyId,
            'active',
          ])
        ).rowCount,
        invites: (await c.query('select 1 from invites where agency_id = $1', [team.agencyId]))
          .rowCount,
        name: (
          await c.query<{ name: string }>('select name from agencies where id = $1', [
            team.agencyId,
          ])
        ).rows[0]?.name,
      }));
      expect(state).toEqual({ members: 3, invites: 0, name: 'Agency csrf' });
    },
  );

  it('accepts a matching Origin, and a matching Referer when Origin is absent', async () => {
    const r = unsafe().find((x) => x.name === 'POST invites');
    if (r === undefined) throw new Error('route');
    const viaOrigin = await call(r.handler, r.path, {
      method: r.method,
      cookie: h.cookieFor(team.owner.userId),
      params: r.params,
      body: { email: 'origin@example.com', role: 'agent' },
    });
    expect(viaOrigin.status).toBe(201);
    const viaReferer = await call(r.handler, r.path, {
      method: r.method,
      cookie: h.cookieFor(team.owner.userId),
      params: r.params,
      body: { email: 'referer@example.com', role: 'agent' },
      origin: null,
      referer: 'http://127.0.0.1:3100/team',
    });
    expect(viaReferer.status).toBe(201);
  });

  it('does not apply to safe methods', async () => {
    const r = authedRoutes({
      agencyId: team.agencyId,
      userId: team.agent.userId,
      inviteId: team.agencyId,
    })[0];
    const res = await call(r?.handler, '/api/me', {
      cookie: h.cookieFor(team.owner.userId),
      origin: 'https://evil.example',
    });
    expect(res.status).toBe(200);
  });

  it('sign-out is state-changing too', async () => {
    const logout = unsafe().find((r) => r.name === 'POST /api/auth/logout');
    const refused = await call(logout?.handler, '/api/auth/logout', {
      method: 'POST',
      origin: null,
    });
    expect(refused.status).toBe(403);
    expect(refused.setCookies).toEqual([]);
    const ok = await call(logout?.handler, '/api/auth/logout', { method: 'POST' });
    expect(ok.status).toBe(303);
    expect(ok.setCookies.join('\n')).toMatch(/tt_session=; .*Max-Age=0/);
  });
});
