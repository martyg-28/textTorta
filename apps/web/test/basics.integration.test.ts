import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeAgency, makeTeam, makeUser, withClient } from '../../../packages/core/test/helpers';
import { call, errorOf, startHarness, type ApiHarness } from './harness';
import { GET as agencyGet, PATCH as agencyPatch } from '../app/api/agencies/[agencyId]/route';
import { POST as agenciesPost } from '../app/api/agencies/route';
import { GET as meGet } from '../app/api/me/route';
import { POST as selectPost } from '../app/api/session/agency/route';

let h: ApiHarness;

beforeAll(async () => {
  h = await startHarness();
});

afterAll(async () => {
  await h.close();
});

describe('GET /api/me', () => {
  it('returns the user and the memberships read from the database', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'me');
    const res = await call(meGet, '/api/me', { cookie: h.cookieFor(x.agent.userId) });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      user: { id: x.agent.userId, email: x.agent.email, emailVerified: true },
      memberships: [{ agencyId: x.agencyId, agencyName: 'Agency me', role: 'agent' }],
      activeAgencyId: x.agencyId,
    });
  });

  it('honours the selected-agency cookie only for an agency the user belongs to', async () => {
    const a = await makeAgency(h.db, 'me-a');
    const b = await makeAgency(h.db, 'me-b');
    const foreign = await call(meGet, '/api/me', {
      cookie: `${h.cookieFor(a.owner.userId)}; tt_agency=${b.agencyId}`,
    });
    expect((foreign.json as { activeAgencyId: string }).activeAgencyId).toBe(a.agencyId);
    const own = await call(meGet, '/api/me', {
      cookie: `${h.cookieFor(a.owner.userId)}; tt_agency=${a.agencyId}`,
    });
    expect((own.json as { activeAgencyId: string }).activeAgencyId).toBe(a.agencyId);
  });

  it('reports an unverified email as unverified', async () => {
    const u = await makeUser(h.db, 'me-unverified', false);
    const res = await call(meGet, '/api/me', { cookie: h.cookieFor(u.userId) });
    expect(res.json).toMatchObject({
      user: { emailVerified: false },
      memberships: [],
      activeAgencyId: null,
    });
  });
});

describe('POST /api/agencies', () => {
  const create = (userId: string, body: unknown, extra: object = {}) =>
    call(agenciesPost, '/api/agencies', {
      method: 'POST',
      cookie: h.cookieFor(userId),
      body,
      ...extra,
    });

  it('creates an agency with the caller as owner and selects it', async () => {
    const u = await makeUser(h.db, 'creator');
    const res = await create(u.userId, { name: '  Acme Torta  ' });
    expect(res.status).toBe(201);
    const { agencyId } = res.json as { agencyId: string };
    expect(res.setCookies.join('\n')).toMatch(
      new RegExp(`tt_agency=${agencyId}; Path=/; Max-Age=\\d+; HttpOnly; SameSite=Lax`),
    );
    const me = await call(meGet, '/api/me', { cookie: h.cookieFor(u.userId) });
    expect((me.json as { memberships: unknown[] }).memberships).toEqual([
      { agencyId, agencyName: 'Acme Torta', role: 'owner' },
    ]);
    const view = await call(agencyGet, `/api/agencies/${agencyId}`, {
      cookie: h.cookieFor(u.userId),
      params: { agencyId },
    });
    expect(view.json).toMatchObject({
      role: 'owner',
      agency: { name: 'Acme Torta', liveSendingEnabled: false },
    });
  });

  it('gives agencies with the same name different addresses (two people, or one person on purpose later)', async () => {
    const u = await makeUser(h.db, 'twins');
    const v = await makeUser(h.db, 'twins-other');
    const one = await create(u.userId, { name: 'Same Name' });
    const two = await create(v.userId, { name: 'Same Name' });
    expect([one.status, two.status]).toEqual([201, 201]);
    expect((one.json as { agencyId: string }).agencyId).not.toBe(
      (two.json as { agencyId: string }).agencyId,
    );
    // Same person, same name, a few seconds apart: one agency (a double click), see P2-007. A chosen address
    // is never de-duplicated by name.
    const again = await create(u.userId, { name: 'Same Name' });
    expect((again.json as { agencyId: string }).agencyId).toBe(
      (one.json as { agencyId: string }).agencyId,
    );
    const chosen = await create(u.userId, { name: 'Same Name', slug: `twins-${Date.now()}` });
    expect(chosen.status).toBe(201);
    expect((chosen.json as { agencyId: string }).agencyId).not.toBe(
      (one.json as { agencyId: string }).agencyId,
    );
  });

  it('ARC-03: a 200-character name is created, a 201-character name is a 400 invalid_input (create and rename)', async () => {
    const u = await makeUser(h.db, 'longname');
    const ok = await create(u.userId, { name: 'n'.repeat(200) });
    expect(ok.status).toBe(201);
    const { agencyId } = ok.json as { agencyId: string };
    for (const length of [201, 300, 400]) {
      const tooLong = await create(u.userId, { name: 'n'.repeat(length) });
      expect([tooLong.status, errorOf(tooLong).code], String(length)).toEqual([
        400,
        'invalid_input',
      ]);
      const rename = await call(agencyPatch, `/api/agencies/${agencyId}`, {
        method: 'PATCH',
        cookie: h.cookieFor(u.userId),
        params: { agencyId },
        body: { name: 'n'.repeat(length) },
      });
      expect([rename.status, errorOf(rename).code], String(length)).toEqual([400, 'invalid_input']);
    }
  });

  it('refuses names that are empty, blank or only invisible characters (400 invalid_input)', async () => {
    const u = await makeUser(h.db, 'blank');
    for (const name of ['', '   ', '\t\n', ' ', '​', '﻿', '⁠', ' ​  ', 'x'.repeat(201)]) {
      const res = await create(u.userId, { name });
      expect(res.status, JSON.stringify(name)).toBe(400);
      expect(errorOf(res).code).toBe('invalid_input');
    }
  });

  it('a chosen slug that is taken is a 409 and creates nothing', async () => {
    const u = await makeUser(h.db, 'slugger');
    expect((await create(u.userId, { name: 'One', slug: 'taken-slug-one' })).status).toBe(201);
    const dup = await create(u.userId, { name: 'Two', slug: 'taken-slug-one' });
    expect([dup.status, errorOf(dup).code]).toEqual([409, 'slug_taken']);
    const count = await withClient(h.t.ownerUrl, (c) =>
      c.query("select 1 from agencies where name = 'Two'"),
    );
    expect(count.rowCount).toBe(0);
  });

  it('refuses unknown fields, a bad slug, non-JSON, a wrong content type and a huge body', async () => {
    const u = await makeUser(h.db, 'strict');
    expect((await create(u.userId, { name: 'X', owner: 'someone' })).status).toBe(400);
    expect((await create(u.userId, { name: 'X', slug: 'Not A Slug!' })).status).toBe(400);
    expect((await create(u.userId, { name: 5 })).status).toBe(400);
    expect((await create(u.userId, [])).status).toBe(400);
    expect((await create(u.userId, undefined, { rawBody: '{nope' })).status).toBe(400);
    const wrongType = await create(u.userId, undefined, {
      rawBody: '{"name":"X"}',
      contentType: 'text/plain',
    });
    expect([wrongType.status, errorOf(wrongType).code]).toEqual([415, 'unsupported_media_type']);
    const none = await create(u.userId, undefined, { rawBody: '{"name":"X"}', contentType: null });
    expect(none.status).toBe(415);
    const big = await create(u.userId, undefined, {
      rawBody: JSON.stringify({ name: 'x'.repeat(40_000) }),
    });
    expect([big.status, errorOf(big).code]).toEqual([413, 'payload_too_large']);
  });

  it('never returns a stack trace, SQL or a database name in an error', async () => {
    const u = await makeUser(h.db, 'leaks');
    const bodies = [
      await create(u.userId, { name: '' }),
      await create(u.userId, { name: 'X', slug: "x'; drop table agencies; --" }),
      await call(agencyGet, '/api/agencies/not-a-uuid', {
        cookie: h.cookieFor(u.userId),
        params: { agencyId: 'not-a-uuid' },
      }),
    ];
    for (const r of bodies) {
      expect(r.text).not.toMatch(
        /\bat \w+.*\(|node_modules|select |insert |SQLSTATE|pg_|tt_test_|TT00/i,
      );
      expect(Object.keys(errorOf(r)).sort()).toEqual(['code', 'message']);
    }
  });
});

describe('POST /api/session/agency', () => {
  const select = (userId: string, agencyId: unknown) =>
    call(selectPost, '/api/session/agency', {
      method: 'POST',
      cookie: h.cookieFor(userId),
      body: { agencyId },
    });

  it('selects an agency the user belongs to and sets an httpOnly SameSite=Lax cookie', async () => {
    const a = await makeAgency(h.db, 'sel-a');
    const res = await select(a.owner.userId, a.agencyId);
    expect(res.status).toBe(200);
    expect(res.setCookies).toHaveLength(1);
    expect(res.setCookies[0]).toMatch(
      /^tt_agency=[0-9a-f-]{36}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax$/,
    );
  });

  it('refuses an agency the user does not belong to, or no longer belongs to, and sets no cookie', async () => {
    const a = await makeAgency(h.db, 'sel-mine');
    const b = await makeTeam(h.db, h.t.ownerUrl, 'sel-theirs');
    const other = await select(a.owner.userId, b.agencyId);
    expect([other.status, errorOf(other).code, other.setCookies]).toEqual([403, 'forbidden', []]);
    const ghost = await select(a.owner.userId, '00000000-0000-4000-8000-00000000beef');
    expect(ghost.status).toBe(403);
    const bad = await select(a.owner.userId, 'nope');
    expect(bad.status).toBe(400);
    const cookie = h.cookieFor(b.agent.userId);
    await withClient(h.t.ownerUrl, (c) =>
      c.query("update memberships set status = 'removed' where agency_id = $1 and user_id = $2", [
        b.agencyId,
        b.agent.userId,
      ]),
    );
    const removed = await call(selectPost, '/api/session/agency', {
      method: 'POST',
      cookie,
      body: { agencyId: b.agencyId },
    });
    expect(removed.status).toBe(403);
  });
});

describe('PATCH /api/agencies/:agencyId (rename)', () => {
  it('renames for an owner and rejects invisible-only names', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'rename');
    const params = { agencyId: x.agencyId };
    const path = `/api/agencies/${x.agencyId}`;
    const ok = await call(agencyPatch, path, {
      method: 'PATCH',
      cookie: h.cookieFor(x.owner.userId),
      params,
      body: { name: 'Better Name' },
    });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ agency: { name: 'Better Name' } });
    for (const name of ['​', '  ', '﻿⁠']) {
      const bad = await call(agencyPatch, path, {
        method: 'PATCH',
        cookie: h.cookieFor(x.owner.userId),
        params,
        body: { name },
      });
      expect([bad.status, errorOf(bad).code]).toEqual([400, 'invalid_input']);
    }
  });
});
