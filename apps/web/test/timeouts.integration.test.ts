import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { inviteMember } from '@texttorta/core';
import { makeAgency, makeUser } from '../../../packages/core/test/helpers';
import { call, errorOf, startHarness, type ApiHarness } from './harness';
import { POST as acceptPost } from '../app/api/invites/accept/route';
import { GET as meGet } from '../app/api/me/route';

let h: ApiHarness;

beforeAll(async () => {
  h = await startHarness({ pool: { max: 2, lockTimeoutMs: 300, connectionTimeoutMs: 250 } });
});

afterAll(async () => {
  await h.close();
});

describe('G5: database timeouts surface as a retryable 503', () => {
  it('accepting an invite blocked on a held agency lock is 503 lock_timeout with Retry-After', async () => {
    const a = await makeAgency(h.db, 'http-lock');
    const invitee = await makeUser(h.db, 'http-lock-invitee');
    const invite = await inviteMember(
      h.db,
      { agencyId: a.agencyId, userId: a.owner.userId },
      { email: invitee.email, role: 'agent' },
    );
    const holder = new pg.Client({ connectionString: h.t.ownerUrl });
    await holder.connect();
    await holder.query('begin');
    await holder.query('select 1 from agencies where id = $1 for no key update', [a.agencyId]);
    try {
      const res = await call(acceptPost, '/api/invites/accept', {
        method: 'POST',
        cookie: h.cookieFor(invitee.userId),
        body: { token: invite.token },
      });
      expect([res.status, errorOf(res).code]).toEqual([503, 'lock_timeout']);
      expect(res.headers.get('retry-after')).toBe('1');
    } finally {
      await holder.query('rollback');
      await holder.end();
    }
    const ok = await call(acceptPost, '/api/invites/accept', {
      method: 'POST',
      cookie: h.cookieFor(invitee.userId),
      body: { token: invite.token },
    });
    expect(ok.status).toBe(200);
  });

  it('a request that cannot get a database connection is 503 service_unavailable with Retry-After', async () => {
    const u = await makeUser(h.db, 'http-pool');
    const held = await Promise.all([h.db.systemPool.connect(), h.db.systemPool.connect()]);
    try {
      const res = await call(meGet, '/api/me', { cookie: h.cookieFor(u.userId) });
      expect([res.status, errorOf(res).code]).toEqual([503, 'service_unavailable']);
      expect(res.headers.get('retry-after')).toBe('1');
      expect(res.text).not.toMatch(/timeout|pool|connect/i);
    } finally {
      for (const c of held) c.release();
    }
    expect((await call(meGet, '/api/me', { cookie: h.cookieFor(u.userId) })).status).toBe(200);
  });
});
