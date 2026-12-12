import http from 'node:http';
import https from 'node:https';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { makeTeam, makeUser, withClient } from '../../../packages/core/test/helpers';
import { call, errorOf, startHarness, type ApiHarness, type CallResult } from './harness';
import {
  GET as invitesGet,
  POST as invitesPost,
} from '../app/api/agencies/[agencyId]/invites/route';
import { DELETE as inviteDelete } from '../app/api/agencies/[agencyId]/invites/[inviteId]/route';
import { GET as membersGet } from '../app/api/agencies/[agencyId]/members/route';
import { POST as acceptPost } from '../app/api/invites/accept/route';
import { GET as meGet } from '../app/api/me/route';

let h: ApiHarness;

beforeAll(async () => {
  h = await startHarness({ idp: true });
});

afterAll(async () => {
  await h.close();
});

interface Created {
  token: string;
  inviteId: string;
  inviteUrl: string;
  body: Record<string, unknown>;
}

async function invite(
  agencyId: string,
  byUserId: string,
  email: string,
  role = 'agent',
): Promise<Created> {
  const res = await call(invitesPost, `/api/agencies/${agencyId}/invites`, {
    method: 'POST',
    cookie: h.cookieFor(byUserId),
    params: { agencyId },
    body: { email, role },
  });
  expect(res.status, res.text).toBe(201);
  const body = res.json as { invite: { id: string }; inviteUrl: string };
  const token = body.inviteUrl.split('/invite/')[1] as string;
  return {
    token,
    inviteId: body.invite.id,
    inviteUrl: body.inviteUrl,
    body: res.json as Record<string, unknown>,
  };
}

const accept = (userId: string, token: string): Promise<CallResult> =>
  call(acceptPost, '/api/invites/accept', {
    method: 'POST',
    cookie: h.cookieFor(userId),
    body: { token },
  });

describe('inviting', () => {
  it('returns the link once, built from APP_BASE_URL, and says email is not sent', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'inv-link');
    const created = await invite(x.agencyId, x.owner.userId, '  New.Person@Example.COM ');
    expect(created.inviteUrl).toMatch(/^http:\/\/127\.0\.0\.1:3100\/invite\/[A-Za-z0-9_-]{43}$/);
    expect(created.body).toMatchObject({
      emailDelivery: 'not_sent',
      invite: { email: 'new.person@example.com', role: 'agent' },
    });
    // Listing never shows the token or the link again.
    const list = await call(invitesGet, `/api/agencies/${x.agencyId}/invites`, {
      cookie: h.cookieFor(x.owner.userId),
      params: { agencyId: x.agencyId },
    });
    expect(list.status).toBe(200);
    expect(list.text).not.toContain(created.token);
    expect(list.text).not.toContain('/invite/');
    expect((list.json as { invites: { email: string }[] }).invites.map((i) => i.email)).toEqual([
      'new.person@example.com',
    ]);
  });

  it('never stores or logs the raw token', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'inv-secret');
    const created = await invite(x.agencyId, x.owner.userId, 'secret@example.com');
    const dump = await withClient(h.t.ownerUrl, async (c) => {
      const parts: string[] = [];
      for (const table of ['invites', 'audit_log', 'memberships', 'users', 'agencies']) {
        const { rows } = await c.query<{ j: string }>(
          `select row_to_json(t)::text as j from ${table} t`,
        );
        parts.push(...rows.map((r) => r.j));
      }
      return parts.join('\n');
    });
    expect(dump).not.toContain(created.token);
    expect(JSON.stringify(h.logs)).not.toContain(created.token);
    expect(JSON.stringify(h.logs)).not.toContain('/invite/');
  });

  it('G1: inviting makes no identity-provider call and no network request at all', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'inv-idp');
    const idp = h.idp as NonNullable<typeof h.idp>;
    const before = idp.requests.length;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const httpsSpy = vi.spyOn(https, 'request');
    const httpSpy = vi.spyOn(http, 'request');
    try {
      const created = await invite(x.agencyId, x.owner.userId, 'Fresh.Person@Example.com');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(httpsSpy).not.toHaveBeenCalled();
      expect(httpSpy).not.toHaveBeenCalled();
      expect(idp.requests.length).toBe(before);
      // No account was created anywhere: the response says nothing of an identity provider, and the
      // invitee has no user row until they sign in themselves.
      expect(Object.keys(created.body).sort()).toEqual(['emailDelivery', 'invite', 'inviteUrl']);
      const users = await withClient(h.t.ownerUrl, (c) =>
        c.query("select 1 from users where email = 'fresh.person@example.com'"),
      );
      expect(users.rowCount).toBe(0);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('G1: the web app and core have no dependency on an identity-provider SDK', async () => {
    for (const rel of ['package.json', 'apps/web/package.json', 'packages/core/package.json']) {
      const text = await readFile(path.resolve(import.meta.dirname, '../../..', rel), 'utf8');
      expect(text, rel).not.toMatch(/@aws-sdk|aws-sdk-client-mock|@texttorta\/providers/);
    }
  });

  it('rejects bad addresses and roles with 400 and distinct codes', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'inv-bad');
    const send = (body: unknown) =>
      call(invitesPost, `/api/agencies/${x.agencyId}/invites`, {
        method: 'POST',
        cookie: h.cookieFor(x.owner.userId),
        params: { agencyId: x.agencyId },
        body,
      });
    expect(errorOf(await send({ email: 'not-an-email', role: 'agent' })).code).toBe(
      'invalid_email',
    );
    expect(errorOf(await send({ email: 'ünï@example.com', role: 'agent' })).code).toBe(
      'email_not_ascii',
    );
    expect(errorOf(await send({ email: 'a@example.com', role: 'superuser' })).code).toBe(
      'invalid_input',
    );
    expect(errorOf(await send({ email: 'a@example.com' })).code).toBe('invalid_input');
    expect((await send({ email: 'a@example.com', role: 'agent', extra: 1 })).status).toBe(400);
  });
});

describe('B5: accepting an invite', () => {
  it('succeeds for the invited, verified user and creates the membership', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'acc-ok');
    const invitee = await makeUser(h.db, 'invitee', true);
    const created = await invite(x.agencyId, x.owner.userId, invitee.email, 'admin');
    const res = await accept(invitee.userId, created.token);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ agencyId: x.agencyId, role: 'admin' });
    expect(res.setCookies.join('\n')).toMatch(
      new RegExp(`tt_agency=${x.agencyId}; .*HttpOnly; SameSite=Lax`),
    );
    const me = await call(meGet, '/api/me', { cookie: h.cookieFor(invitee.userId) });
    expect((me.json as { memberships: { agencyId: string; role: string }[] }).memberships).toEqual([
      { agencyId: x.agencyId, agencyName: 'Agency acc-ok', role: 'admin' },
    ]);
    const members = await call(membersGet, `/api/agencies/${x.agencyId}/members`, {
      cookie: h.cookieFor(invitee.userId),
      params: { agencyId: x.agencyId },
    });
    expect(members.status).toBe(200);
    const pending = await call(invitesGet, `/api/agencies/${x.agencyId}/invites`, {
      cookie: h.cookieFor(x.owner.userId),
      params: { agencyId: x.agencyId },
    });
    expect((pending.json as { invites: unknown[] }).invites).toEqual([]);
  });

  it('gives each failure its own status and code, and creates no membership', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'acc-fail');
    const rows = async (): Promise<number> =>
      (
        await withClient(h.t.ownerUrl, (c) =>
          c.query('select 1 from memberships where agency_id = $1', [x.agencyId]),
        )
      ).rowCount ?? 0;
    const before = await rows();

    // wrong email: a verified user whose address is not the invited one
    const stranger = await makeUser(h.db, 'stranger', true);
    const forStranger = await invite(x.agencyId, x.owner.userId, 'someone.else@example.com');
    const mismatch = await accept(stranger.userId, forStranger.token);

    // unverified email: the right address, not verified by the identity provider
    const unverified = await makeUser(h.db, 'unverified', false);
    const forUnverified = await invite(x.agencyId, x.owner.userId, unverified.email);
    const notVerified = await accept(unverified.userId, forUnverified.token);

    // expired
    const lateUser = await makeUser(h.db, 'late', true);
    const forLate = await invite(x.agencyId, x.owner.userId, lateUser.email);
    await withClient(h.t.ownerUrl, (c) =>
      c.query("update invites set expires_at = now() - interval '1 minute' where id = $1", [
        forLate.inviteId,
      ]),
    );
    const expired = await accept(lateUser.userId, forLate.token);

    // revoked, through the API
    const revokedUser = await makeUser(h.db, 'revoked', true);
    const forRevoked = await invite(x.agencyId, x.owner.userId, revokedUser.email);
    const revoke = await call(
      inviteDelete,
      `/api/agencies/${x.agencyId}/invites/${forRevoked.inviteId}`,
      {
        method: 'DELETE',
        cookie: h.cookieFor(x.owner.userId),
        params: { agencyId: x.agencyId, inviteId: forRevoked.inviteId },
      },
    );
    expect(revoke.status).toBe(204);
    const revoked = await accept(revokedUser.userId, forRevoked.token);

    // unknown token
    const unknown = await accept(stranger.userId, 'A'.repeat(43));

    expect(await rows()).toBe(before);
    const results = [mismatch, notVerified, expired, revoked, unknown].map((r) => ({
      status: r.status,
      code: errorOf(r).code,
      message: errorOf(r).message,
    }));
    expect(results.map((r) => [r.status, r.code])).toEqual([
      [403, 'invite_email_mismatch'],
      [403, 'email_not_verified'],
      [409, 'invite_expired'],
      [409, 'invite_revoked'],
      [404, 'invite_not_found'],
    ]);
    // Distinct, human-readable messages that name no address and no token.
    expect(new Set(results.map((r) => r.message)).size).toBe(5);
    for (const r of results) {
      expect(r.message).not.toMatch(/@|example\.com/);
    }
    expect(mismatch.setCookies).toEqual([]);
  });

  it('a used token cannot be used again, by anyone', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'acc-reuse');
    const invitee = await makeUser(h.db, 'reuse', true);
    const created = await invite(x.agencyId, x.owner.userId, invitee.email);
    expect((await accept(invitee.userId, created.token)).status).toBe(200);
    const again = await accept(invitee.userId, created.token);
    expect([again.status, errorOf(again).code]).toEqual([409, 'invite_already_accepted']);
    const other = await makeUser(h.db, 'reuse2', true);
    const byOther = await accept(other.userId, created.token);
    expect([byOther.status, errorOf(byOther).code]).toEqual([409, 'invite_already_accepted']);
  });

  it('two simultaneous accepts of one token create exactly one membership', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'acc-race');
    const invitee = await makeUser(h.db, 'race', true);
    const created = await invite(x.agencyId, x.owner.userId, invitee.email);
    const results = await Promise.all(
      [1, 2, 3, 4].map(() => accept(invitee.userId, created.token)),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
  });

  it('an invite for someone who is already an active member cannot be accepted', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'acc-readd');
    const created = await invite(x.agencyId, x.owner.userId, x.agent.email, 'admin');
    const early = await accept(x.agent.userId, created.token);
    expect([early.status, errorOf(early).code]).toEqual([409, 'already_member']);
  });

  it('cannot be accepted by a request without a valid Origin or session', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'acc-authn');
    const invitee = await makeUser(h.db, 'authn', true);
    const created = await invite(x.agencyId, x.owner.userId, invitee.email);
    const noSession = await call(acceptPost, '/api/invites/accept', {
      method: 'POST',
      body: { token: created.token },
    });
    expect(noSession.status).toBe(401);
    const noOrigin = await call(acceptPost, '/api/invites/accept', {
      method: 'POST',
      cookie: h.cookieFor(invitee.userId),
      body: { token: created.token },
      origin: null,
    });
    expect(noOrigin.status).toBe(403);
    expect((await accept(invitee.userId, created.token)).status).toBe(200);
  });
});
