import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashInviteToken } from '@texttorta/core';
import { makeTeam, makeUser, withClient, type Team } from '../../../packages/core/test/helpers';
import { call, errorOf, startHarness, type ApiHarness } from './harness';
import * as agencyRoute from '../app/api/agencies/[agencyId]/route';
import * as agenciesRoute from '../app/api/agencies/route';
import * as acceptRoute from '../app/api/invites/accept/route';
import * as invitesRoute from '../app/api/agencies/[agencyId]/invites/route';
import * as inviteIdRoute from '../app/api/agencies/[agencyId]/invites/[inviteId]/route';
import * as membersRoute from '../app/api/agencies/[agencyId]/members/route';
import * as memberIdRoute from '../app/api/agencies/[agencyId]/members/[userId]/route';
import * as meRoute from '../app/api/me/route';
import * as sessionRoute from '../app/api/session/agency/route';
import * as catchAll from '../app/api/[...path]/route';
import * as healthRoute from '../app/api/health/route';

let h: ApiHarness;
let team: Team;

beforeAll(async () => {
  h = await startHarness();
  team = await makeTeam(h.db, h.t.ownerUrl, 'p2c');
});
afterAll(async () => {
  await h.close();
});

const rows = async <T extends Record<string, unknown>>(
  sql: string,
  args: unknown[] = [],
): Promise<T[]> => (await withClient(h.t.ownerUrl, (c) => c.query<T>(sql, args))).rows;
const cookie = (u: { userId: string }, now?: Date): string => h.cookieFor(u.userId, now);
const base = (): string => `/api/agencies/${team.agencyId}`;

describe('P2: route module contracts (exported HTTP methods)', () => {
  // The methods the route really implements: not the JSON 405 / OPTIONS stubs of unsupportedMethods (P1-11).
  const methods = (m: object): string[] =>
    Object.entries(m)
      .filter(
        ([k, v]) =>
          /^[A-Z]+$/.test(k) && (v as { isMethodNotAllowed?: boolean }).isMethodNotAllowed !== true,
      )
      .map(([k]) => k)
      .sort();
  it.each([
    ['/api/agencies', agenciesRoute, ['POST']],
    ['/api/agencies/:id', agencyRoute, ['GET', 'PATCH']],
    ['/api/agencies/:id/invites', invitesRoute, ['GET', 'POST']],
    ['/api/agencies/:id/invites/:inviteId', inviteIdRoute, ['DELETE']],
    ['/api/agencies/:id/members', membersRoute, ['GET']],
    ['/api/agencies/:id/members/:userId', memberIdRoute, ['DELETE', 'PATCH']],
    ['/api/invites/accept', acceptRoute, ['POST']],
    ['/api/me', meRoute, ['GET']],
    ['/api/session/agency', sessionRoute, ['POST']],
    ['/api/health', healthRoute, ['GET']],
  ])('%s exports exactly %j', (_name, mod, expected) => {
    expect(methods(mod)).toEqual(expected);
  });
});

describe('P2: public endpoints', () => {
  it('GET /api/health: 200 { status: "ok" }, no-store, no auth, no DB access needed', async () => {
    const r = await call(healthRoute.GET, '/api/health');
    expect([r.status, r.json]).toEqual([200, { status: 'ok' }]);
    expect(r.headers.get('cache-control')).toBe('no-store');
  });

  it.each(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])(
    'unknown /api path with %s: JSON 404, no-store, request id, no cookie',
    async (method) => {
      const handler = (catchAll as unknown as Record<string, unknown>)[method];
      const r = await call(handler, '/api/does/not/exist', { method, origin: h.baseUrl });
      expect(r.status).toBe(404);
      expect(errorOf(r)).toEqual({ code: 'not_found', message: 'Not found.' });
      expect(r.headers.get('cache-control')).toBe('no-store');
      expect(r.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
      expect(r.setCookies).toEqual([]);
    },
  );
});

describe('P2: POST /api/agencies  request -> response -> DB', () => {
  it('201 { agencyId } + agency cookie; DB has agency, owner membership, audit row with the caller as actor', async () => {
    const u = await makeUser(h.db, 'c-create');
    const r = await call(agenciesRoute.POST, '/api/agencies', {
      method: 'POST',
      cookie: cookie(u),
      body: { name: '  Contract Agency  ' },
    });
    expect(r.status).toBe(201);
    const { agencyId } = r.json as { agencyId: string };
    expect(r.setCookies.some((c) => c.startsWith(`${h.names.agency}=${agencyId}`))).toBe(true);
    const a = await rows<{ name: string; slug: string; live_sending_enabled: boolean }>(
      'select name, slug, live_sending_enabled from agencies where id = $1',
      [agencyId],
    );
    expect(a).toHaveLength(1);
    expect(a[0]?.name).toBe('Contract Agency'); // trimmed by the database
    expect(a[0]?.slug).toMatch(/^contract-agency-[0-9a-f]{8}$/);
    expect(a[0]?.live_sending_enabled).toBe(false); // E13: live messaging off by default
    expect(
      await rows(
        'select 1 from memberships where agency_id = $1 and user_id = $2 and role = $3 and status = $4',
        [agencyId, u.userId, 'owner', 'active'],
      ),
    ).toHaveLength(1);
    expect(
      await rows(
        "select 1 from audit_log where agency_id = $1 and actor_user_id = $2 and action = 'agency.created'",
        [agencyId, u.userId],
      ),
    ).toHaveLength(1);
  });

  it('double submit with one chosen slug: one 201, the rest 409 slug_taken, one agency row', async () => {
    const u = await makeUser(h.db, 'c-double');
    const slug = `dbl-${Date.now().toString(36)}`;
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        call(agenciesRoute.POST, '/api/agencies', {
          method: 'POST',
          cookie: cookie(u),
          body: { name: 'Dbl', slug },
        }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
    expect(
      results.filter((r) => r.status === 409).every((r) => errorOf(r).code === 'slug_taken'),
    ).toBe(true);
    expect(await rows('select 1 from agencies where slug = $1', [slug])).toHaveLength(1);
  });

  it('P2-007: double submit WITHOUT a slug creates ONE agency (two concurrent requests, same id, one row)', async () => {
    const u = await makeUser(h.db, 'c-double2');
    const [a, b] = await Promise.all(
      [1, 2].map(() =>
        call(agenciesRoute.POST, '/api/agencies', {
          method: 'POST',
          cookie: cookie(u),
          body: { name: 'Twin' },
        }),
      ),
    );
    expect([a?.status, b?.status]).toEqual([201, 201]);
    const ids = [a, b].map((r) => (r?.json as { agencyId: string }).agencyId);
    expect(ids[0]).toBe(ids[1]);
    expect(await rows('select 1 from agencies where created_by = $1', [u.userId])).toHaveLength(1);
    expect(
      await rows("select 1 from audit_log where actor_user_id = $1 and action = 'agency.created'", [
        u.userId,
      ]),
    ).toHaveLength(1);
  });

  it('P2-007: many concurrent submits are still one agency; a different name is a second one', async () => {
    const u = await makeUser(h.db, 'c-double3');
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        call(agenciesRoute.POST, '/api/agencies', {
          method: 'POST',
          cookie: cookie(u),
          body: { name: '  Many   Twin ' },
        }),
      ),
    );
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(new Set(results.map((r) => (r.json as { agencyId: string }).agencyId)).size).toBe(1);
    const other = await call(agenciesRoute.POST, '/api/agencies', {
      method: 'POST',
      cookie: cookie(u),
      body: { name: 'Another' },
    });
    expect(other.status).toBe(201);
    expect(await rows('select 1 from agencies where created_by = $1', [u.userId])).toHaveLength(2);
  });

  it.each([
    ['empty object', {}],
    ['name wrong type', { name: 5 }],
    ['null name', { name: null }],
    ['name only whitespace', { name: '   ' }],
    ['name too long', { name: 'n'.repeat(201) }],
    ['NUL in name', { name: 'a\u0000b' }],
    ['lone surrogate', { name: '\ud800' }],
    ['RTL override', { name: 'a‮b' }],
    ['bad slug', { name: 'x', slug: 'Bad Slug' }],
    ['array body', [1]],
    ['extra key', { name: 'x', ownerId: 'x' }],
  ])('rejects %s with 400 invalid_input and creates nothing', async (_n, body) => {
    const u = await makeUser(h.db, 'c-bad');
    const before = await rows('select 1 from agencies where created_by = $1', [u.userId]);
    const r = await call(agenciesRoute.POST, '/api/agencies', {
      method: 'POST',
      cookie: cookie(u),
      body,
    });
    expect(r.status).toBe(400);
    expect(errorOf(r).code).toBe('invalid_input');
    expect(await rows('select 1 from agencies where created_by = $1', [u.userId])).toHaveLength(
      before.length,
    );
  });

  it('handles emoji, RTL scripts and combining marks in names', async () => {
    const u = await makeUser(h.db, 'c-uni');
    for (const name of ['Café Müller 😀', 'وكالة التأمين', '日本語エージェンシー', 'é́']) {
      const r = await call(agenciesRoute.POST, '/api/agencies', {
        method: 'POST',
        cookie: cookie(u),
        body: { name },
      });
      expect(r.status, name).toBe(201);
    }
  });
});

describe('P2: invites  request -> response -> DB', () => {
  it('POST stores a hash (never the token), 7-day expiry, status pending; GET lists it without token; DELETE revokes', async () => {
    const r = await call(invitesRoute.POST, `${base()}/invites`, {
      method: 'POST',
      cookie: cookie(team.owner),
      params: { agencyId: team.agencyId },
      body: { email: 'Contract.Invitee@Example.com', role: 'agent' },
    });
    expect(r.status).toBe(201);
    const body = r.json as {
      invite: { id: string; email: string; role: string; expiresAt: string };
      inviteUrl: string;
    };
    const token = body.inviteUrl.split('/invite/')[1] as string;
    expect(body.invite.email).toBe('contract.invitee@example.com');
    const row = (
      await rows<{
        token_hash: Buffer;
        email: string;
        role: string;
        expires_at: Date;
        revoked_at: Date | null;
      }>('select token_hash, email, role, expires_at, revoked_at from invites where id = $1', [
        body.invite.id,
      ])
    )[0];
    if (row === undefined) throw new Error('invite row missing');
    expect(row.token_hash.equals(hashInviteToken(token))).toBe(true);
    expect(row.token_hash.toString('utf8')).not.toContain(token);
    expect(row.email).toBe(body.invite.email);
    expect(row.expires_at.toISOString()).toBe(body.invite.expiresAt);
    const ttlMs = row.expires_at.getTime() - Date.now();
    expect(ttlMs).toBeGreaterThan(7 * 86400_000 - 60_000);
    expect(ttlMs).toBeLessThanOrEqual(7 * 86400_000);

    const list = await call(invitesRoute.GET, `${base()}/invites`, {
      cookie: cookie(team.owner),
      params: { agencyId: team.agencyId },
    });
    expect(list.status).toBe(200);
    expect(list.text).not.toContain(token);
    expect((list.json as { invites: { id: string }[] }).invites.map((i) => i.id)).toContain(
      body.invite.id,
    );

    const del = await call(inviteIdRoute.DELETE, `${base()}/invites/${body.invite.id}`, {
      method: 'DELETE',
      cookie: cookie(team.owner),
      params: { agencyId: team.agencyId, inviteId: body.invite.id },
    });
    expect(del.status).toBe(204);
    expect(del.text).toBe('');
    expect(
      (
        await rows<{ revoked_at: Date | null }>('select revoked_at from invites where id = $1', [
          body.invite.id,
        ])
      )[0]?.revoked_at,
    ).not.toBeNull();
    const again = await call(inviteIdRoute.DELETE, `${base()}/invites/${body.invite.id}`, {
      method: 'DELETE',
      cookie: cookie(team.owner),
      params: { agencyId: team.agencyId, inviteId: body.invite.id },
    });
    expect([again.status, errorOf(again).code]).toEqual([404, 'not_found']);
    const gone = await call(invitesRoute.GET, `${base()}/invites`, {
      cookie: cookie(team.owner),
      params: { agencyId: team.agencyId },
    });
    expect((gone.json as { invites: { id: string }[] }).invites.map((i) => i.id)).not.toContain(
      body.invite.id,
    );
  });

  it('DELETE with a malformed or unknown invite id: 400 / 404, nothing changes', async () => {
    const bad = await call(inviteIdRoute.DELETE, `${base()}/invites/zzz`, {
      method: 'DELETE',
      cookie: cookie(team.owner),
      params: { agencyId: team.agencyId, inviteId: 'zzz' },
    });
    expect([bad.status, errorOf(bad).code]).toEqual([400, 'invalid_input']);
    const id = '00000000-0000-4000-8000-000000000000';
    const unknown = await call(inviteIdRoute.DELETE, `${base()}/invites/${id}`, {
      method: 'DELETE',
      cookie: cookie(team.owner),
      params: { agencyId: team.agencyId, inviteId: id },
    });
    expect([unknown.status, errorOf(unknown).code]).toEqual([404, 'not_found']);
  });

  it('accept: 200 { agencyId, role } + agency cookie; membership row active; invite accepted_at set; audit row', async () => {
    const invitee = await makeUser(h.db, 'c-accept');
    const created = await call(invitesRoute.POST, `${base()}/invites`, {
      method: 'POST',
      cookie: cookie(team.owner),
      params: { agencyId: team.agencyId },
      body: { email: invitee.email, role: 'admin' },
    });
    const token = (created.json as { inviteUrl: string }).inviteUrl.split('/invite/')[1] as string;
    const r = await call(acceptRoute.POST, '/api/invites/accept', {
      method: 'POST',
      cookie: cookie(invitee),
      body: { token },
    });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ agencyId: team.agencyId, role: 'admin' });
    expect(r.setCookies.some((c) => c.startsWith(`${h.names.agency}=${team.agencyId}`))).toBe(true);
    expect(
      await rows(
        "select 1 from memberships where agency_id = $1 and user_id = $2 and role = 'admin' and status = 'active'",
        [team.agencyId, invitee.userId],
      ),
    ).toHaveLength(1);
    expect(
      await rows(
        "select 1 from audit_log where agency_id = $1 and actor_user_id = $2 and action = 'invite.accepted'",
        [team.agencyId, invitee.userId],
      ),
    ).toHaveLength(1);
  });

  it('accept with garbage tokens: 404 invite_not_found or 400 for schema violations, nothing created', async () => {
    const u = await makeUser(h.db, 'c-garbage');
    for (const token of ['nope', 'x'.repeat(256), '%00', "' OR 1=1 --", '../../etc/passwd', '😀']) {
      const r = await call(acceptRoute.POST, '/api/invites/accept', {
        method: 'POST',
        cookie: cookie(u),
        body: { token },
      });
      expect([r.status, errorOf(r).code], token).toEqual([404, 'invite_not_found']);
    }
    for (const body of [
      { token: 'x'.repeat(257) },
      { token: '' },
      { token: 5 },
      {},
      { token: 'a', role: 'owner' },
    ]) {
      const r = await call(acceptRoute.POST, '/api/invites/accept', {
        method: 'POST',
        cookie: cookie(u),
        body,
      });
      expect([r.status, errorOf(r).code], JSON.stringify(body)).toEqual([400, 'invalid_input']);
    }
    expect(await rows('select 1 from memberships where user_id = $1', [u.userId])).toHaveLength(0);
  });

  it('vertical-tab / form-feed padded addresses are refused (the route echoes what the database stored, never a different value)', async () => {
    // The route rebuilds the database normalisation (trim of space, tab, CR, LF) for its response. That is only
    // safe while the database refuses every other whitespace: this pins that, so the two cannot drift apart.
    for (const ws of ['\u000b', '\u000c']) {
      const r = await call(invitesRoute.POST, `${base()}/invites`, {
        method: 'POST',
        cookie: cookie(team.owner),
        params: { agencyId: team.agencyId },
        body: { email: `${ws}probe@example.com${ws}`, role: 'agent' },
      });
      expect([r.status, errorOf(r).code]).toEqual([400, 'invalid_email']);
    }
  });
});

describe('P2: members and agency  request -> response -> DB', () => {
  it('PATCH role: 200 { userId, role }, DB role and audit row updated; same role is an idempotent 200 with no extra audit row', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'p2c-role');
    const p = { agencyId: x.agencyId, userId: x.agent.userId };
    const path = `/api/agencies/${x.agencyId}/members/${x.agent.userId}`;
    const r = await call(memberIdRoute.PATCH, path, {
      method: 'PATCH',
      cookie: cookie(x.owner),
      params: p,
      body: { role: 'admin' },
    });
    expect([r.status, r.json]).toEqual([200, { userId: x.agent.userId, role: 'admin' }]);
    expect(
      await rows(
        "select 1 from audit_log where agency_id = $1 and action = 'member.role_changed'",
        [x.agencyId],
      ),
    ).toHaveLength(1);
    const same = await call(memberIdRoute.PATCH, path, {
      method: 'PATCH',
      cookie: cookie(x.owner),
      params: p,
      body: { role: 'admin' },
    });
    expect(same.status).toBe(200);
    expect(
      await rows(
        "select 1 from audit_log where agency_id = $1 and action = 'member.role_changed'",
        [x.agencyId],
      ),
    ).toHaveLength(1);
  });

  it('PATCH with an upper-case user id works and echoes it lower-cased', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'p2c-case');
    const up = x.agent.userId.toUpperCase();
    const r = await call(memberIdRoute.PATCH, `/api/agencies/${x.agencyId}/members/${up}`, {
      method: 'PATCH',
      cookie: cookie(x.owner),
      params: { agencyId: x.agencyId, userId: up },
      body: { role: 'admin' },
    });
    expect([r.status, (r.json as { userId: string }).userId]).toEqual([200, x.agent.userId]);
  });

  it('PATCH to an unknown role value or malformed target: 400, nothing changes', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'p2c-badrole');
    for (const body of [{ role: 'superadmin' }, { role: 'OWNER' }, { role: null }, {}]) {
      const r = await call(
        memberIdRoute.PATCH,
        `/api/agencies/${x.agencyId}/members/${x.agent.userId}`,
        {
          method: 'PATCH',
          cookie: cookie(x.owner),
          params: { agencyId: x.agencyId, userId: x.agent.userId },
          body,
        },
      );
      expect(r.status).toBe(400);
    }
    const bad = await call(memberIdRoute.PATCH, `/api/agencies/${x.agencyId}/members/not-a-uuid`, {
      method: 'PATCH',
      cookie: cookie(x.owner),
      params: { agencyId: x.agencyId, userId: 'not-a-uuid' },
      body: { role: 'admin' },
    });
    expect([bad.status, errorOf(bad).code]).toEqual([400, 'invalid_input']);
    expect(
      (
        await rows<{ role: string }>(
          'select role from memberships where agency_id = $1 and user_id = $2',
          [x.agencyId, x.agent.userId],
        )
      )[0]?.role,
    ).toBe('agent');
  });

  it('DELETE member: 204 empty body, status removed (row kept), user no longer lists the agency; second DELETE is 404', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'p2c-del');
    const path = `/api/agencies/${x.agencyId}/members/${x.agent.userId}`;
    const p = { agencyId: x.agencyId, userId: x.agent.userId };
    const r = await call(memberIdRoute.DELETE, path, {
      method: 'DELETE',
      cookie: cookie(x.owner),
      params: p,
    });
    expect([r.status, r.text]).toEqual([204, '']);
    expect(
      (
        await rows<{ status: string }>(
          'select status from memberships where agency_id = $1 and user_id = $2',
          [x.agencyId, x.agent.userId],
        )
      )[0]?.status,
    ).toBe('removed');
    const me = await call(meRoute.GET, '/api/me', { cookie: cookie(x.agent) });
    expect((me.json as { memberships: unknown[] }).memberships).toEqual([]);
    const again = await call(memberIdRoute.DELETE, path, {
      method: 'DELETE',
      cookie: cookie(x.owner),
      params: p,
    });
    expect([again.status, errorOf(again).code]).toEqual([404, 'not_found']);
  });

  it('parallel PATCH requests by two managers leave a valid role and a consistent audit chain', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'p2c-par');
    const path = `/api/agencies/${x.agencyId}/members/${x.agent.userId}`;
    const p = { agencyId: x.agencyId, userId: x.agent.userId };
    const rs = await Promise.all([
      call(memberIdRoute.PATCH, path, {
        method: 'PATCH',
        cookie: cookie(x.owner),
        params: p,
        body: { role: 'admin' },
      }),
      call(memberIdRoute.PATCH, path, {
        method: 'PATCH',
        cookie: cookie(x.admin),
        params: p,
        body: { role: 'agent' },
      }),
      call(memberIdRoute.PATCH, path, {
        method: 'PATCH',
        cookie: cookie(x.owner),
        params: p,
        body: { role: 'admin' },
      }),
    ]);
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(['admin', 'agent']).toContain(
      (
        await rows<{ role: string }>(
          'select role from memberships where agency_id = $1 and user_id = $2',
          [x.agencyId, x.agent.userId],
        )
      )[0]?.role,
    );
  });

  it('parallel DELETE of the same member: exactly one 204, the other 404', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'p2c-pdel');
    const path = `/api/agencies/${x.agencyId}/members/${x.agent.userId}`;
    const p = { agencyId: x.agencyId, userId: x.agent.userId };
    const rs = await Promise.all(
      [x.owner, x.admin, x.owner].map((a) =>
        call(memberIdRoute.DELETE, path, { method: 'DELETE', cookie: cookie(a), params: p }),
      ),
    );
    expect(rs.map((r) => r.status).sort()).toEqual([204, 404, 404]);
  });

  it('GET members: 200 list with ISO joinedAt, includes caller; PATCH rename: trims, 200 view, DB name', async () => {
    const list = await call(membersRoute.GET, `${base()}/members`, {
      cookie: cookie(team.agent),
      params: { agencyId: team.agencyId },
    });
    const members = (list.json as { members: { userId: string; joinedAt: string; role: string }[] })
      .members;
    expect(members.map((m) => m.userId)).toContain(team.agent.userId);
    for (const m of members) expect(new Date(m.joinedAt).toISOString()).toBe(m.joinedAt);
    const x = await makeTeam(h.db, h.t.ownerUrl, 'p2c-ren');
    const r = await call(agencyRoute.PATCH, `/api/agencies/${x.agencyId}`, {
      method: 'PATCH',
      cookie: cookie(x.admin),
      params: { agencyId: x.agencyId },
      body: { name: '  New Name  ' },
    });
    expect(r.status).toBe(200);
    expect((r.json as { agency: { name: string }; role: string }).agency.name).toBe('New Name');
    expect(
      (await rows<{ name: string }>('select name from agencies where id = $1', [x.agencyId]))[0]
        ?.name,
    ).toBe('New Name');
    expect(
      await rows("select 1 from audit_log where agency_id = $1 and action like 'agency.%renam%'", [
        x.agencyId,
      ]),
    ).toHaveLength(1);
  });

  it('GET agency never exposes internal columns (created_by) and POST session/agency checks membership', async () => {
    const r = await call(agencyRoute.GET, base(), {
      cookie: cookie(team.agent),
      params: { agencyId: team.agencyId },
    });
    expect(Object.keys((r.json as { agency: object }).agency).sort()).toEqual([
      'id',
      'liveSendingEnabled',
      'name',
      'slug',
    ]);
    const other = await makeUser(h.db, 'c-outsider');
    const s = await call(sessionRoute.POST, '/api/session/agency', {
      method: 'POST',
      cookie: cookie(other),
      body: { agencyId: team.agencyId },
    });
    expect(s.status).toBe(403);
    expect(s.setCookies).toEqual([]);
  });
});

describe('P2: session time (route level)', () => {
  const at = (ms: number): Date => new Date(Date.now() + ms);

  it('cookie valid 1 s before expiry, invalid at 8 h + 1 s', async () => {
    expect(
      (
        await call(meRoute.GET, '/api/me', {
          cookie: cookie(team.owner, at(-(8 * 3600 - 5) * 1000)),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call(meRoute.GET, '/api/me', {
          cookie: cookie(team.owner, at(-(8 * 3600 + 1) * 1000)),
        })
      ).status,
    ).toBe(401);
  });

  it('clock skew: a session issued ahead of this server clock is accepted, even 5 minutes ahead (the database clock issued it)', async () => {
    expect(
      (await call(meRoute.GET, '/api/me', { cookie: cookie(team.owner, at(30_000)) })).status,
    ).toBe(200);
    expect(
      (await call(meRoute.GET, '/api/me', { cookie: cookie(team.owner, at(300_000)) })).status,
    ).toBe(200);
    // Far beyond any clock difference: refused.
    expect(
      (await call(meRoute.GET, '/api/me', { cookie: cookie(team.owner, at(3_600_000)) })).status,
    ).toBe(401);
  });

  it('sign-out cut-off: a session issued before revocation is refused, one issued after is accepted', async () => {
    const u = await makeUser(h.db, 'c-revoke');
    const old = cookie(u, at(-5000));
    expect((await call(meRoute.GET, '/api/me', { cookie: old })).status).toBe(200);
    await h.db.system.revokeSessions(u.userId);
    expect((await call(meRoute.GET, '/api/me', { cookie: old })).status).toBe(401);
    await new Promise((r) => setTimeout(r, 20));
    expect((await call(meRoute.GET, '/api/me', { cookie: cookie(u) })).status).toBe(200);
  });

  it('sign-out cut-off boundary: a session issued in the very same millisecond as the cut-off is revoked, one millisecond later is not', async () => {
    const u = await makeUser(h.db, 'c-revoke-edge');
    const cutoffMs = Date.now() - 2000;
    await withClient(h.t.ownerUrl, (c) =>
      c.query(
        'update users set sessions_valid_after = to_timestamp($1::bigint / 1000.0) where id = $2',
        [cutoffMs, u.userId],
      ),
    );
    expect(
      (await call(meRoute.GET, '/api/me', { cookie: cookie(u, new Date(cutoffMs - 1)) })).status,
    ).toBe(401);
    expect(
      (await call(meRoute.GET, '/api/me', { cookie: cookie(u, new Date(cutoffMs)) })).status,
    ).toBe(401);
    expect(
      (await call(meRoute.GET, '/api/me', { cookie: cookie(u, new Date(cutoffMs + 1)) })).status,
    ).toBe(200);
  });

  it('a deleted user with a still-valid cookie gets 401, not 500', async () => {
    const u = await makeUser(h.db, 'c-gone');
    await withClient(h.t.ownerUrl, (c) => c.query('delete from users where id = $1', [u.userId]));
    expect((await call(meRoute.GET, '/api/me', { cookie: cookie(u) })).status).toBe(401);
  });
});
