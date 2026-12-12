import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeAgency, makeUser, withClient } from '../../../packages/core/test/helpers';
import { call, errorOf, startHarness, type ApiHarness } from './harness';
import { POST as invitesPost } from '../app/api/agencies/[agencyId]/invites/route';
import { POST as agenciesPost } from '../app/api/agencies/route';

let h: ApiHarness;

beforeAll(async () => {
  h = await startHarness();
});

afterAll(async () => {
  await h.close();
});

async function quota(name: string): Promise<number> {
  return withClient(h.t.ownerUrl, async (c) => {
    const { rows } = await c.query<{ n: number }>('select internal_quota($1) as n', [name]);
    return rows[0]?.n ?? -1;
  });
}

describe('G1/H4: each quota answers HTTP 429 with its own code', () => {
  it('the invite that exceeds the pending limit', async () => {
    const a = await makeAgency(h.db, 'http-pending');
    const pending = await quota('pending_invites_per_agency');
    await withClient(h.t.ownerUrl, (c) =>
      c.query(
        `insert into invites (agency_id, email, role, token_hash, expires_at, invited_by, created_at)
         select $1, 'p' || g || '@example.com', 'agent', sha256(convert_to('p' || g, 'UTF8')),
                now() + interval '7 days', $2, now() - interval '3 hours'
           from generate_series(1, $3) g`,
        [a.agencyId, a.owner.userId, pending],
      ),
    );
    const res = await call(invitesPost, `/api/agencies/${a.agencyId}/invites`, {
      method: 'POST',
      cookie: h.cookieFor(a.owner.userId),
      params: { agencyId: a.agencyId },
      body: { email: 'one.too.many@example.com', role: 'agent' },
    });
    expect([res.status, errorOf(res).code]).toEqual([429, 'invite_pending_quota']);
    expect(res.text).not.toContain('one.too.many');
  });

  it('the invite that exceeds the hourly limit, by creating real invites through the route', async () => {
    const a = await makeAgency(h.db, 'http-hourly');
    const hourly = await quota('invites_per_actor_per_hour');
    const send = (i: number) =>
      call(invitesPost, `/api/agencies/${a.agencyId}/invites`, {
        method: 'POST',
        cookie: h.cookieFor(a.owner.userId),
        params: { agencyId: a.agencyId },
        body: { email: `bulk${i}@example.com`, role: 'agent' },
      });
    for (let i = 0; i < hourly; i++) expect((await send(i)).status).toBe(201);
    const refused = await send(hourly);
    expect([refused.status, errorOf(refused).code]).toEqual([429, 'invite_rate_quota']);
  });

  it('the agency that exceeds the per-user limit', async () => {
    const u = await makeUser(h.db, 'http-agencies');
    const cap = await quota('agencies_per_user');
    const create = (i: number) =>
      call(agenciesPost, '/api/agencies', {
        method: 'POST',
        cookie: h.cookieFor(u.userId),
        body: { name: `Agency ${i}` },
      });
    for (let i = 0; i < cap; i++) expect((await create(i)).status).toBe(201);
    const refused = await create(cap);
    expect([refused.status, errorOf(refused).code]).toEqual([429, 'agency_quota']);
    expect(refused.setCookies).toEqual([]);
  });

  it('H4: only the hourly quota sends Retry-After, and each message names its own limit', async () => {
    // Pending: no Retry-After, no mention of an hour.
    const p = await makeAgency(h.db, 'http-h4-pending');
    const pending = await quota('pending_invites_per_agency');
    await withClient(h.t.ownerUrl, (c) =>
      c.query(
        `insert into invites (agency_id, email, role, token_hash, expires_at, invited_by, created_at)
         select $1, 'q' || g || '@example.com', 'agent', sha256(convert_to('q' || g, 'UTF8')),
                now() + interval '7 days', $2, now() - interval '3 hours'
           from generate_series(1, $3) g`,
        [p.agencyId, p.owner.userId, pending],
      ),
    );
    const refusedPending = await call(invitesPost, `/api/agencies/${p.agencyId}/invites`, {
      method: 'POST',
      cookie: h.cookieFor(p.owner.userId),
      params: { agencyId: p.agencyId },
      body: { email: 'x@example.com', role: 'agent' },
    });
    expect(refusedPending.status).toBe(429);
    expect(refusedPending.headers.get('retry-after')).toBeNull();
    expect(errorOf(refusedPending).message).toMatch(/pending invitations/);
    expect(errorOf(refusedPending).message).not.toMatch(/hour/);

    // Hourly: the oldest counted invite was created 50 minutes ago, so about 10 minutes.
    const a = await makeAgency(h.db, 'http-h4-hourly');
    const hourly = await quota('invites_per_actor_per_hour');
    await withClient(h.t.ownerUrl, (c) =>
      c.query(
        `insert into invites (agency_id, email, role, token_hash, expires_at, invited_by, created_at, revoked_at)
         select $1, 'r' || g || '@example.com', 'agent', sha256(convert_to('r' || g, 'UTF8')),
                now() + interval '7 days', $2,
                now() - make_interval(mins => case when g = 1 then 50 else 5 end), now()
           from generate_series(1, $3) g`,
        [a.agencyId, a.owner.userId, hourly],
      ),
    );
    const refusedRate = await call(invitesPost, `/api/agencies/${a.agencyId}/invites`, {
      method: 'POST',
      cookie: h.cookieFor(a.owner.userId),
      params: { agencyId: a.agencyId },
      body: { email: 'y@example.com', role: 'agent' },
    });
    expect([refusedRate.status, errorOf(refusedRate).code]).toEqual([429, 'invite_rate_quota']);
    const wait = Number(refusedRate.headers.get('retry-after'));
    expect(wait).toBeGreaterThan(590);
    expect(wait).toBeLessThanOrEqual(600);
    expect(errorOf(refusedRate).message).toMatch(/last hour.*Try again in about 10 minutes/);
    expect(errorOf(refusedRate).message).not.toMatch(/revoke/i);

    // Agency: no Retry-After and no talk of invitations.
    const u = await makeUser(h.db, 'http-h4-agencies');
    const cap = await quota('agencies_per_user');
    for (let i = 0; i < cap; i++) {
      await call(agenciesPost, '/api/agencies', {
        method: 'POST',
        cookie: h.cookieFor(u.userId),
        body: { name: `Agency ${i}` },
      });
    }
    const refusedAgency = await call(agenciesPost, '/api/agencies', {
      method: 'POST',
      cookie: h.cookieFor(u.userId),
      body: { name: 'One too many' },
    });
    expect([refusedAgency.status, errorOf(refusedAgency).code]).toEqual([429, 'agency_quota']);
    expect(refusedAgency.headers.get('retry-after')).toBeNull();
    expect(errorOf(refusedAgency).message).toMatch(/agencies/);
    expect(errorOf(refusedAgency).message).not.toMatch(/invit/i);
  });
});
