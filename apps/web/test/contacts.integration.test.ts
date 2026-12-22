import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeAgency, makeTeam, makeUser, type Team } from '../../../packages/core/test/helpers';
import { call, errorOf, startHarness, type ApiHarness, type CallResult } from './harness';
import { GET as listGet, POST as createPost } from '../app/api/agencies/[agencyId]/contacts/route';
import { POST as searchPost } from '../app/api/agencies/[agencyId]/contacts/search/route';
import {
  DELETE as oneDelete,
  GET as oneGet,
  PATCH as onePatch,
} from '../app/api/agencies/[agencyId]/contacts/[contactId]/route';
import { DELETE as memberDelete } from '../app/api/agencies/[agencyId]/members/[userId]/route';

let h: ApiHarness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

const cookie = (u: { userId: string }): string => h.cookieFor(u.userId);

interface ContactJson {
  id: string;
  phone: string;
  phoneDisplay: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  company: string | null;
  region: string | null;
  source: string;
  createdAt: string;
  updatedAt: string;
}

const base = (t: Team): string => `/api/agencies/${t.agencyId}/contacts`;

const list = (t: Team, as: { userId: string }, query = ''): Promise<CallResult> =>
  call(listGet, `${base(t)}${query}`, { cookie: cookie(as), params: { agencyId: t.agencyId } });

const search = (t: Team, as: { userId: string }, body: unknown): Promise<CallResult> =>
  call(searchPost, `${base(t)}/search`, {
    method: 'POST',
    cookie: cookie(as),
    params: { agencyId: t.agencyId },
    body,
  });

const create = (t: Team, as: { userId: string }, body: unknown): Promise<CallResult> =>
  call(createPost, base(t), {
    method: 'POST',
    cookie: cookie(as),
    params: { agencyId: t.agencyId },
    body,
  });

const one = (
  fn: unknown,
  t: Team,
  as: { userId: string },
  id: string,
  method: string,
  body?: unknown,
): Promise<CallResult> =>
  call(fn, `${base(t)}/${id}`, {
    method,
    cookie: cookie(as),
    params: { agencyId: t.agencyId, contactId: id },
    body,
  });

const idOf = (r: CallResult): string => (r.json as ContactJson).id;

describe('contacts API: owner and admin write, an agent reads', () => {
  it('lets an owner create, read, change and delete, and shows the phone formatted', async () => {
    const t = await makeTeam(h.db, h.t.ownerUrl, 'c-owner');
    const made = await create(t, t.owner, {
      phone: '415-555-0142',
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'Ada@Example.com',
      company: 'Analytical',
      region: 'CA',
    });
    expect(made.status).toBe(201);
    expect(made.headers.get('cache-control')).toBe('no-store');
    const c = made.json as ContactJson;
    expect(c).toMatchObject({
      phone: '+14155550142',
      phoneDisplay: '(415) 555-0142',
      firstName: 'Ada',
      email: 'ada@example.com',
      region: 'CA',
      source: 'manual',
    });
    expect(Object.keys(c).sort()).toEqual(
      [
        'company',
        'createdAt',
        'email',
        'firstName',
        'id',
        'lastName',
        'phone',
        'phoneDisplay',
        'region',
        'source',
        'updatedAt',
      ].sort(),
    );
    expect((await one(oneGet, t, t.agent, c.id, 'GET')).json).toEqual(c);

    const patched = await one(onePatch, t, t.admin, c.id, 'PATCH', {
      company: null,
      phone: '(415) 555-0199',
    });
    expect(patched.status).toBe(200);
    expect(patched.json).toMatchObject({ company: null, phone: '+14155550199' });

    expect((await one(oneDelete, t, t.owner, c.id, 'DELETE')).status).toBe(204);
    expect((await one(oneGet, t, t.owner, c.id, 'GET')).status).toBe(404);
    expect((await one(oneDelete, t, t.owner, c.id, 'DELETE')).status).toBe(404);
  });

  it('lets an agent list and search but refuses create, change and delete with 403', async () => {
    const t = await makeTeam(h.db, h.t.ownerUrl, 'c-agent');
    const made = await create(t, t.admin, { phone: '4155550143', firstName: 'Grace' });
    const id = idOf(made);
    const listed = await list(t, t.agent);
    expect(listed.status).toBe(200);
    expect((listed.json as { items: ContactJson[] }).items.map((x) => x.id)).toEqual([id]);
    const byName = await search(t, t.agent, { q: 'grace' });
    expect((byName.json as { items: unknown[] }).items).toHaveLength(1);
    const byPhone = await search(t, t.agent, { q: '415-555' });
    expect((byPhone.json as { items: unknown[] }).items).toHaveLength(1);

    const denied = [
      await create(t, t.agent, { phone: '4155550144' }),
      await one(onePatch, t, t.agent, id, 'PATCH', { firstName: 'Mallory' }),
      await one(oneDelete, t, t.agent, id, 'DELETE'),
    ];
    for (const r of denied) {
      expect(r.status).toBe(403);
      expect(errorOf(r).code).toBe('forbidden');
    }
    const after = await one(oneGet, t, t.owner, id, 'GET');
    expect(after.json).toMatchObject({ firstName: 'Grace' });
    expect((await list(t, t.owner)).json).toMatchObject({ next_cursor: null, partial: false });
  });

  it('refuses a removed member on every contacts route', async () => {
    const t = await makeTeam(h.db, h.t.ownerUrl, 'c-removed');
    const id = idOf(await create(t, t.owner, { phone: '4155550145' }));
    const gone = await call(memberDelete, `/api/agencies/${t.agencyId}/members/${t.admin.userId}`, {
      method: 'DELETE',
      cookie: cookie(t.owner),
      params: { agencyId: t.agencyId, userId: t.admin.userId },
    });
    expect(gone.status).toBe(204);
    const results = [
      await list(t, t.admin),
      await create(t, t.admin, { phone: '4155550146' }),
      await one(oneGet, t, t.admin, id, 'GET'),
      await one(onePatch, t, t.admin, id, 'PATCH', { company: 'x' }),
      await one(oneDelete, t, t.admin, id, 'DELETE'),
    ];
    for (const r of results) expect(r.status).toBe(403);
  });
});

describe('contacts API: one agency never sees or touches another', () => {
  it('answers 403 for a foreign agency in the path and 404 for a foreign contact id', async () => {
    const a = await makeTeam(h.db, h.t.ownerUrl, 'c-iso-a');
    const b = await makeAgency(h.db, 'c-iso-b');
    const id = idOf(await create(a, a.owner, { phone: '4155550150', firstName: 'Secret' }));
    // B's owner, with A's agency id in the path.
    const viaPath = await call(listGet, base(a), {
      cookie: cookie(b.owner),
      params: { agencyId: a.agencyId },
    });
    expect(viaPath.status).toBe(403);
    expect(viaPath.text).not.toContain('Secret');
    // B's owner, with their own agency in the path and A's contact id.
    const bTeam = { agencyId: b.agencyId } as Team;
    for (const [fn, method, body] of [
      [oneGet, 'GET', undefined],
      [onePatch, 'PATCH', { firstName: 'Hacked' }],
      [oneDelete, 'DELETE', undefined],
    ] as const) {
      const r = await one(fn, bTeam, b.owner, id, method, body);
      expect(r.status, method).toBe(404);
      expect(errorOf(r).code).toBe('not_found');
    }
    const unknown = await one(
      oneGet,
      bTeam,
      b.owner,
      '00000000-0000-4000-8000-000000000bad',
      'GET',
    );
    expect(unknown.status).toBe(404);
    expect((await one(oneGet, a, a.owner, id, 'GET')).json).toMatchObject({ firstName: 'Secret' });
  });

  it('answers a duplicate phone with 409, identically whether or not another agency has it', async () => {
    const a = await makeTeam(h.db, h.t.ownerUrl, 'c-dup-a');
    const b = await makeTeam(h.db, h.t.ownerUrl, 'c-dup-b');
    await create(a, a.owner, { phone: '4155550160' });
    await create(b, b.owner, { phone: '4155550161' });
    // The same number is fine in a second agency.
    expect((await create(b, b.owner, { phone: '4155550160' })).status).toBe(201);
    const dupA = await create(a, a.owner, { phone: '(415) 555-0160' });
    const dupB = await create(b, b.owner, { phone: '(415) 555-0161' });
    expect(dupA.status).toBe(409);
    expect(errorOf(dupA).code).toBe('contact_exists');
    expect(dupB.text).toBe(dupA.text);
    // A number held only by the other agency is simply created.
    const fresh = await makeTeam(h.db, h.t.ownerUrl, 'c-dup-c');
    expect((await create(fresh, fresh.owner, { phone: '4155550160' })).status).toBe(201);
  });
});

describe('contacts API: validation', () => {
  const NUL = String.fromCharCode(0);
  const LONE = String.fromCharCode(0xd800);
  const BIDI = String.fromCharCode(0x202e);

  it('rejects bad text in every field with 400 and creates nothing', async () => {
    const t = await makeTeam(h.db, h.t.ownerUrl, 'c-text');
    const fields = ['firstName', 'lastName', 'email', 'company'] as const;
    for (const bad of [NUL, LONE, BIDI, 'x'.repeat(401)]) {
      for (const field of fields) {
        const r = await create(t, t.owner, { phone: '4155550170', [field]: `a${bad}b` });
        expect(r.status, field).toBe(400);
        expect(errorOf(r).code).toBe('invalid_input');
      }
    }
    expect((await create(t, t.owner, { phone: `415${NUL}5550170` })).status).toBe(400);
    expect((await create(t, t.owner, { phone: '4155550170', region: 'ZZ' })).status).toBe(400);
    expect((await list(t, t.owner)).json).toMatchObject({ items: [] });
  });

  it('gives a clear, specific error for a bad phone number and keeps the code stable', async () => {
    const t = await makeTeam(h.db, h.t.ownerUrl, 'c-phone');
    const cases: [string, RegExp][] = [
      ['12345', /digit|length|10/i],
      ['(055) 555-0142', /area code/i],
      ['415-555-0142 ext 5', /extension/i],
      ['hello', /digits/i],
    ];
    for (const [phone, message] of cases) {
      const r = await create(t, t.owner, { phone });
      expect(r.status, phone).toBe(400);
      expect(errorOf(r).code).toBe('invalid_phone');
      expect(errorOf(r).message).toMatch(message);
    }
  });

  it('rejects unknown keys, an empty change, a non-object body and an oversize body', async () => {
    const t = await makeTeam(h.db, h.t.ownerUrl, 'c-shape');
    const id = idOf(await create(t, t.owner, { phone: '4155550171' }));
    for (const extra of [
      { agencyId: t.agencyId },
      { source: 'import' },
      { createdBy: t.owner.userId },
      { id },
      { consent: true },
    ]) {
      expect((await create(t, t.owner, { phone: '4155550172', ...extra })).status).toBe(400);
      expect((await one(onePatch, t, t.owner, id, 'PATCH', extra)).status).toBe(400);
    }
    expect((await one(onePatch, t, t.owner, id, 'PATCH', {})).status).toBe(400);
    expect((await one(onePatch, t, t.owner, id, 'PATCH', { phone: null })).status).toBe(400);
    expect((await create(t, t.owner, [])).status).toBe(400);
    expect(
      (await create(t, t.owner, { phone: '4155550173', company: 'x'.repeat(20_000) })).status,
    ).toBe(413);
    expect((await one(onePatch, t, t.owner, 'not-a-uuid', 'PATCH', { company: 'x' })).status).toBe(
      400,
    );
  });

  it('refuses a body that is not JSON', async () => {
    const t = await makeTeam(h.db, h.t.ownerUrl, 'c-ctype');
    const r = await call(createPost, base(t), {
      method: 'POST',
      cookie: cookie(t.owner),
      params: { agencyId: t.agencyId },
      rawBody: 'phone=4155550174',
      contentType: 'application/x-www-form-urlencoded',
    });
    expect(r.status).toBe(415);
  });

  it('validates the list query: bounds, unknown and repeated parameters, bad cursor, bad text', async () => {
    const t = await makeTeam(h.db, h.t.ownerUrl, 'c-query');
    for (let i = 0; i < 3; i += 1) await create(t, t.owner, { phone: `415555018${i}` });
    for (const limit of ['0', '101', '-1', '1.5', 'abc', '', '1e2', '0050', '9999']) {
      const r = await list(t, t.owner, `?limit=${encodeURIComponent(limit)}`);
      expect(r.status, `limit=${limit}`).toBe(400);
    }
    expect((await list(t, t.owner, '?limit=1')).status).toBe(200);
    expect((await list(t, t.owner, '?limit=100')).status).toBe(200);
    // K6: each wrong query says what is wrong, in a fixed sentence that does not echo the value.
    const messages: [string, RegExp][] = [
      ['?foo=1', /Unknown query parameter.*only cursor and limit/],
      ['?q=grace', /Searching moved to POST .*\/contacts\/search/],
      ['?q=a&q=b', /Searching moved to POST/],
      ['?limit=1&limit=2', /limit parameter may be given only once/],
      ['?cursor=a&cursor=b', /cursor parameter may be given only once/],
      ['?limit=0', /limit must be a whole number from 1 to 100/],
      ['?cursor=%00', /cursor is not valid/],
    ];
    for (const [qs, message] of messages) {
      const r = await list(t, t.owner, qs);
      expect(r.status, qs).toBe(400);
      expect(errorOf(r).code).toBe('invalid_input');
      expect(errorOf(r).message, qs).toMatch(message);
      expect(errorOf(r).message).not.toContain('grace');
    }
    for (const cursor of [
      'garbage',
      '!!!',
      Buffer.from('{"v":2}').toString('base64url'),
      Buffer.from('[]').toString('base64url'),
      'a'.repeat(901),
    ]) {
      const r = await list(t, t.owner, `?cursor=${encodeURIComponent(cursor)}`);
      expect(r.status, cursor.slice(0, 20)).toBe(400);
      expect(errorOf(r).code).toBe('invalid_input');
    }
  });

  it('pages through the list with limit and cursor, once each, and binds a cursor to its query', async () => {
    const t = await makeTeam(h.db, h.t.ownerUrl, 'c-page');
    for (let i = 0; i < 5; i += 1) {
      await create(t, t.owner, { phone: `415555019${i}`, firstName: `Pat${i}` });
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    let first: { next_cursor: string | null } | undefined;
    for (let guard = 0; guard < 10; guard += 1) {
      const qs: string = `?limit=2${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`;
      const r = await list(t, t.owner, qs);
      expect(r.status).toBe(200);
      const page = r.json as {
        items: ContactJson[];
        next_cursor: string | null;
        partial: boolean;
      };
      expect(Object.keys(page).sort()).toEqual(['items', 'next_cursor', 'partial']);
      expect(page.partial).toBe(false);
      first ??= page;
      seen.push(...page.items.map((x) => x.id));
      if (page.next_cursor === null) break;
      cursor = page.next_cursor;
    }
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    // The cursor of a plain listing is refused for a search, and a search cursor for another query.
    const reuse = await search(t, t.owner, { q: 'pat', cursor: first?.next_cursor ?? '' });
    expect(reuse.status).toBe(400);
    const made = await search(t, t.owner, { q: 'pat', limit: 2 });
    const cursor2 = (made.json as { next_cursor: string }).next_cursor;
    expect((await search(t, t.owner, { q: 'pat', limit: 2, cursor: cursor2 })).status).toBe(200);
    expect((await search(t, t.owner, { q: 'pata', limit: 2, cursor: cursor2 })).status).toBe(400);
    expect((await list(t, t.owner, `?cursor=${encodeURIComponent(cursor2)}`)).status).toBe(400);
  });

  it('does not let another user probe by sending someone else’s user id as the actor', async () => {
    const t = await makeTeam(h.db, h.t.ownerUrl, 'c-claims');
    const stranger = await makeUser(h.db, 'stranger');
    const r = await call(createPost, base(t), {
      method: 'POST',
      cookie: cookie(stranger),
      params: { agencyId: t.agencyId },
      body: { phone: '4155550199' },
      headers: { 'X-User-Id': t.owner.userId, 'X-Role': 'owner' },
    });
    expect(r.status).toBe(403);
  });
});

describe('F8: POST /contacts/search with more than five words', () => {
  it('D2: answers 200 and finds a company by its full name', async () => {
    const t = await makeTeam(h.db, h.t.ownerUrl, 'c-search-terms');
    const company = 'The Law Offices of Smith and Associates';
    await create(t, t.owner, { phone: '4155550142', company });
    const res = await search(t, t.owner, { q: company });
    expect(res.status).toBe(200);
    expect((res.json as { items: ContactJson[] }).items).toHaveLength(1);
  });

  it('D6: accepts a 200-character query, counted in characters', async () => {
    const t = await makeTeam(h.db, h.t.ownerUrl, 'c-search-long');
    expect((await search(t, t.owner, { q: 'x'.repeat(200) })).status).toBe(200);
    expect((await search(t, t.owner, { q: '\u{1F600}'.repeat(200) })).status).toBe(200);
    expect((await search(t, t.owner, { q: 'x'.repeat(201) })).status).toBe(400);
  });
});

describe('K1: POST /contacts/search', () => {
  it('finds by substring, answers query_too_short, and puts nothing the user typed in a URL', async () => {
    const t = await makeTeam(h.db, h.t.ownerUrl, 'c-search');
    await create(t, t.owner, { phone: '4155550150', company: 'Acme Roofing And Gutters' });
    await create(t, t.owner, { phone: '4155550151', firstName: 'Jo', email: 'jo@sunrise.test' });
    const mid = await search(t, t.agent, { q: 'gutters' });
    expect(mid.status).toBe(200);
    expect(mid.json).toMatchObject({ next_cursor: null, partial: false });
    expect((mid.json as { items: ContactJson[] }).items).toHaveLength(1);
    expect(
      ((await search(t, t.agent, { q: '@sunrise' })).json as { items: unknown[] }).items.length,
    ).toBe(1);
    const short = await search(t, t.agent, { q: 'a' });
    expect(short.status).toBe(400);
    expect(errorOf(short)).toMatchObject({
      code: 'query_too_short',
      message: 'Type at least 2 characters (or 3 digits of a phone number) to search.',
    });
    expect((await search(t, t.agent, { q: '' })).status).toBe(400);
  });

  it('validates the body: strict keys, types, bounds and hidden characters', async () => {
    const NUL = String.fromCharCode(0);
    const BIDI = String.fromCharCode(0x202e);
    const t = await makeTeam(h.db, h.t.ownerUrl, 'c-search-body');
    for (const body of [
      {},
      { q: 5 },
      { q: 'ab', agencyId: t.agencyId },
      { q: 'ab', limit: 0 },
      { q: 'ab', limit: 101 },
      { q: 'ab', limit: 1.5 },
      { q: 'x'.repeat(201) },
      { q: `ab${NUL}c` },
      { q: `ab${BIDI}c` },
      { q: 'ab\u200Bcd' },
      { q: 'ab', cursor: 'garbage' },
    ]) {
      const r = await search(t, t.owner, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('is scoped to the caller: a member of another agency gets 403, an outsider cannot search by id', async () => {
    const a = await makeTeam(h.db, h.t.ownerUrl, 'c-search-a');
    const b = await makeTeam(h.db, h.t.ownerUrl, 'c-search-b');
    await create(a, a.owner, { phone: '4155550160', firstName: 'Secretive' });
    const r = await call(searchPost, `${base(a)}/search`, {
      method: 'POST',
      cookie: cookie(b.owner),
      params: { agencyId: a.agencyId },
      body: { q: 'secretive' },
    });
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.json)).not.toContain('Secretive');
    expect(
      ((await search(b, b.owner, { q: 'secretive' })).json as { items: unknown[] }).items,
    ).toEqual([]);
  });
});
