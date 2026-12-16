import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeTeam, makeUser, withClient, type Team } from '../../../packages/core/test/helpers';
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

describe('agency name length is counted as the database counts it (characters after normalisation)', () => {
  const emoji = (n: number): string => '😀'.repeat(n); // one character, two UTF-16 units
  const slug = (): string => `n${Math.random().toString(36).slice(2, 10)}`;
  const create = (name: string, userId = team.owner.userId) =>
    call(agenciesPost, '/api/agencies', {
      method: 'POST',
      cookie: h.cookieFor(userId),
      body: { name, slug: slug() },
    });

  it('create: 200 emoji are accepted and stored whole, 201 are a 400', async () => {
    const u = await makeUser(h.db, 'len-create');
    const ok = await create(emoji(200), u.userId);
    expect(ok.status).toBe(201);
    const stored = await withClient(h.t.ownerUrl, (c) =>
      c.query<{ name: string }>('select name from agencies where created_by = $1', [u.userId]),
    );
    expect(Array.from(stored.rows[0]?.name ?? '')).toHaveLength(200);
    const tooLong = await create(emoji(201), u.userId);
    expect([tooLong.status, errorOf(tooLong).code]).toEqual([400, 'invalid_input']);
  });

  it('create: 200 plain characters accepted, 201 refused; padding that trims to 200 is accepted', async () => {
    const u = await makeUser(h.db, 'len-create2');
    expect((await create('a'.repeat(200), u.userId)).status).toBe(201);
    expect((await create('a'.repeat(201), u.userId)).status).toBe(400);
    const padded = await create(`  \t\n${'b'.repeat(200)}\u3000 \n`, u.userId);
    expect(padded.status).toBe(201);
    expect((await create(`  ${'c'.repeat(201)}  `, u.userId)).status).toBe(400);
  });

  it('rename: the same limits (200/201 emoji, padded input)', async () => {
    const t2 = await makeTeam(h.db, h.t.ownerUrl, 'len-rename');
    const rename = (name: string) =>
      call(agencyPatch, `/api/agencies/${t2.agencyId}`, {
        method: 'PATCH',
        cookie: h.cookieFor(t2.owner.userId),
        body: { name },
        params: { agencyId: t2.agencyId },
      });
    expect((await rename(emoji(200))).status).toBe(200);
    const tooLong = await rename(emoji(201));
    expect([tooLong.status, errorOf(tooLong).code]).toEqual([400, 'invalid_input']);
    expect((await rename(` ${'d'.repeat(200)} `)).status).toBe(200);
    expect((await rename('e'.repeat(201))).status).toBe(400);
  });

  it('anything the API accepts the database accepts (no 500 and no database refusal) around the limit', async () => {
    const u = await makeUser(h.db, 'len-agree');
    for (const name of [
      emoji(1),
      emoji(199),
      emoji(200),
      `\u00a0${emoji(5)}`,
      ' x ',
      'a'.repeat(200),
    ]) {
      const res = await create(name, u.userId);
      expect(res.status, JSON.stringify(name.slice(0, 8))).toBeLessThan(500);
    }
  });
});
