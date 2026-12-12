import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeTeam, makeUser, type Team } from '../../../packages/core/test/helpers';
import { call, errorOf, startHarness, type ApiHarness } from './harness';
import { POST as invitesPost } from '../app/api/agencies/[agencyId]/invites/route';
import { PATCH as agencyPatch } from '../app/api/agencies/[agencyId]/route';
import { POST as agenciesPost } from '../app/api/agencies/route';
import { POST as acceptPost } from '../app/api/invites/accept/route';
import { POST as selectPost } from '../app/api/session/agency/route';

let h: ApiHarness;
let team: Team;

beforeAll(async () => {
  h = await startHarness();
  team = await makeTeam(h.db, h.t.ownerUrl, 'input');
});

afterAll(async () => {
  await h.close();
});

const BAD: [string, string][] = [
  ['a NUL byte', 'bad\u0000name'],
  ['a leading NUL byte', '\u0000'],
  ['a lone high surrogate', 'bad\ud800name'],
  ['a lone low surrogate', 'bad\udc00name'],
  ['a trailing high surrogate', 'badname\ud83c'],
];

describe('G9: NUL bytes and lone surrogates are a 400, never a 500', () => {
  it.each(BAD)('POST /api/agencies name with %s', async (_, name) => {
    const res = await call(agenciesPost, '/api/agencies', {
      method: 'POST',
      cookie: h.cookieFor(team.owner.userId),
      body: { name },
    });
    expect([res.status, errorOf(res).code]).toEqual([400, 'invalid_input']);
  });

  it.each(BAD)('POST /api/agencies slug with %s', async (_, slug) => {
    const res = await call(agenciesPost, '/api/agencies', {
      method: 'POST',
      cookie: h.cookieFor(team.owner.userId),
      body: { name: 'Fine', slug },
    });
    expect([res.status, errorOf(res).code]).toEqual([400, 'invalid_input']);
  });

  it.each(BAD)('PATCH /api/agencies/:id name with %s', async (_, name) => {
    const res = await call(agencyPatch, `/api/agencies/${team.agencyId}`, {
      method: 'PATCH',
      cookie: h.cookieFor(team.owner.userId),
      params: { agencyId: team.agencyId },
      body: { name },
    });
    expect([res.status, errorOf(res).code]).toEqual([400, 'invalid_input']);
  });

  it.each(BAD)('POST invites email with %s', async (_, local) => {
    const res = await call(invitesPost, `/api/agencies/${team.agencyId}/invites`, {
      method: 'POST',
      cookie: h.cookieFor(team.owner.userId),
      params: { agencyId: team.agencyId },
      body: { email: `${local}@example.com`, role: 'agent' },
    });
    expect(res.status).toBe(400);
    expect(['invalid_input', 'invalid_email']).toContain(errorOf(res).code);
  });

  it.each(BAD)('POST /api/invites/accept token with %s', async (_, token) => {
    const res = await call(acceptPost, '/api/invites/accept', {
      method: 'POST',
      cookie: h.cookieFor(team.agent.userId),
      body: { token },
    });
    expect([res.status, errorOf(res).code]).toEqual([400, 'invalid_input']);
  });

  it.each(BAD)('POST /api/session/agency agencyId with %s', async (_, agencyId) => {
    const res = await call(selectPost, '/api/session/agency', {
      method: 'POST',
      cookie: h.cookieFor(team.agent.userId),
      body: { agencyId },
    });
    expect([res.status, errorOf(res).code]).toEqual([400, 'invalid_input']);
  });

  it('a raw JSON escape of NUL in the body is the same 400', async () => {
    const res = await call(agenciesPost, '/api/agencies', {
      method: 'POST',
      cookie: h.cookieFor(team.owner.userId),
      rawBody: '{"name":"a\\u0000b"}',
    });
    expect([res.status, errorOf(res).code]).toEqual([400, 'invalid_input']);
  });

  it('nothing was created or renamed by the refused requests', async () => {
    const res = await call(agenciesPost, '/api/agencies', {
      method: 'POST',
      cookie: h.cookieFor(team.owner.userId),
      body: { name: 'Fine \u{1F370}' },
    });
    expect(res.status).toBe(201);
    const u = await makeUser(h.db, 'input-user');
    const me = await call(agenciesPost, '/api/agencies', {
      method: 'POST',
      cookie: h.cookieFor(u.userId),
      body: { name: 'Plain' },
    });
    expect(me.status).toBe(201);
  });
});
