import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  makeAgency,
  makeTeam,
  makeUser,
  type Team,
  withClient,
} from '../../../packages/core/test/helpers';
import { call, errorOf, startHarness, type ApiHarness } from './harness';
import { authedRoutes } from './routes';
import { GET as agencyGet, PATCH as agencyPatch } from '../app/api/agencies/[agencyId]/route';
import {
  GET as invitesGet,
  POST as invitesPost,
} from '../app/api/agencies/[agencyId]/invites/route';
import { DELETE as inviteDelete } from '../app/api/agencies/[agencyId]/invites/[inviteId]/route';
import { GET as membersGet } from '../app/api/agencies/[agencyId]/members/route';
import {
  DELETE as memberDelete,
  PATCH as memberPatch,
} from '../app/api/agencies/[agencyId]/members/[userId]/route';

let h: ApiHarness;

beforeAll(async () => {
  h = await startHarness();
});

afterAll(async () => {
  await h.close();
});

const cookie = (u: { userId: string }): string => h.cookieFor(u.userId);

const dbRole = async (agencyId: string, userId: string): Promise<string | undefined> =>
  (
    await withClient(h.t.ownerUrl, (c) =>
      c.query<{ role: string; status: string }>(
        'select role, status from memberships where agency_id = $1 and user_id = $2',
        [agencyId, userId],
      ),
    )
  ).rows[0]?.role;

const dbStatus = async (agencyId: string, userId: string): Promise<string | undefined> =>
  (
    await withClient(h.t.ownerUrl, (c) =>
      c.query<{ status: string }>(
        'select status from memberships where agency_id = $1 and user_id = $2',
        [agencyId, userId],
      ),
    )
  ).rows[0]?.status;

const dbName = async (agencyId: string): Promise<string | undefined> =>
  (
    await withClient(h.t.ownerUrl, (c) =>
      c.query<{ name: string }>('select name from agencies where id = $1', [agencyId]),
    )
  ).rows[0]?.name;

async function createInvite(team: Team, as: { userId: string }, role: string, email: string) {
  return call(invitesPost, `/api/agencies/${team.agencyId}/invites`, {
    method: 'POST',
    cookie: cookie(as),
    params: { agencyId: team.agencyId },
    body: { email, role },
  });
}

describe('B3: an agent can do nothing that manages the agency', () => {
  it('gets 403 on invite, invite list, revoke, role change, remove and rename, and nothing changes', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'agent-denied');
    const base = `/api/agencies/${x.agencyId}`;
    const params = { agencyId: x.agencyId };
    const invited = await createInvite(x, x.owner, 'agent', 'pending@example.com');
    const inviteId = (invited.json as { invite: { id: string } }).invite.id;
    const as = cookie(x.agent);

    const attempts = [
      await call(invitesPost, `${base}/invites`, {
        method: 'POST',
        cookie: as,
        params,
        body: { email: 'new@example.com', role: 'agent' },
      }),
      await call(invitesGet, `${base}/invites`, { cookie: as, params }),
      await call(inviteDelete, `${base}/invites/${inviteId}`, {
        method: 'DELETE',
        cookie: as,
        params: { ...params, inviteId },
      }),
      await call(memberPatch, `${base}/members/${x.admin.userId}`, {
        method: 'PATCH',
        cookie: as,
        params: { ...params, userId: x.admin.userId },
        body: { role: 'agent' },
      }),
      await call(memberPatch, `${base}/members/${x.agent.userId}`, {
        method: 'PATCH',
        cookie: as,
        params: { ...params, userId: x.agent.userId },
        body: { role: 'owner' },
      }),
      await call(memberDelete, `${base}/members/${x.admin.userId}`, {
        method: 'DELETE',
        cookie: as,
        params: { ...params, userId: x.admin.userId },
      }),
      await call(memberDelete, `${base}/members/${x.agent.userId}`, {
        method: 'DELETE',
        cookie: as,
        params: { ...params, userId: x.agent.userId },
      }),
      await call(agencyPatch, base, {
        method: 'PATCH',
        cookie: as,
        params,
        body: { name: 'Hijacked' },
      }),
    ];
    for (const [i, r] of attempts.entries()) {
      expect(r.status, `attempt ${i}`).toBe(403);
      expect(errorOf(r).code, `attempt ${i}`).toBe('forbidden');
    }
    expect(await dbRole(x.agencyId, x.agent.userId)).toBe('agent');
    expect(await dbRole(x.agencyId, x.admin.userId)).toBe('admin');
    expect(await dbName(x.agencyId)).toBe('Agency agent-denied');
    // The pending invite is still pending.
    const pending = await call(invitesGet, `${base}/invites`, { cookie: cookie(x.owner), params });
    expect((pending.json as { invites: unknown[] }).invites).toHaveLength(1);
  });

  it('can read the agency and the member list', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'agent-reads');
    const params = { agencyId: x.agencyId };
    const agency = await call(agencyGet, `/api/agencies/${x.agencyId}`, {
      cookie: cookie(x.agent),
      params,
    });
    expect(agency.status).toBe(200);
    expect(agency.json).toMatchObject({ role: 'agent', agency: { liveSendingEnabled: false } });
    const members = await call(membersGet, `/api/agencies/${x.agencyId}/members`, {
      cookie: cookie(x.agent),
      params,
    });
    expect(members.status).toBe(200);
    expect(
      (members.json as { members: { role: string }[] }).members.map((m) => m.role).sort(),
    ).toEqual(['admin', 'agent', 'owner']);
  });
});

describe('B3: an admin cannot reach owner powers', () => {
  it('cannot create an owner invite, promote to owner, or touch an owner', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'admin-limits');
    const base = `/api/agencies/${x.agencyId}`;
    const params = { agencyId: x.agencyId };
    const as = cookie(x.admin);

    const ownerInvite = await createInvite(x, x.admin, 'owner', 'wannabe@example.com');
    expect(ownerInvite.status).toBe(403);

    const promote = await call(memberPatch, `${base}/members/${x.agent.userId}`, {
      method: 'PATCH',
      cookie: as,
      params: { ...params, userId: x.agent.userId },
      body: { role: 'owner' },
    });
    expect(promote.status).toBe(403);
    expect(await dbRole(x.agencyId, x.agent.userId)).toBe('agent');

    const demoteOwner = await call(memberPatch, `${base}/members/${x.owner.userId}`, {
      method: 'PATCH',
      cookie: as,
      params: { ...params, userId: x.owner.userId },
      body: { role: 'agent' },
    });
    expect(demoteOwner.status).toBe(403);

    const removeOwner = await call(memberDelete, `${base}/members/${x.owner.userId}`, {
      method: 'DELETE',
      cookie: as,
      params: { ...params, userId: x.owner.userId },
    });
    expect(removeOwner.status).toBe(403);
    expect(await dbRole(x.agencyId, x.owner.userId)).toBe('owner');
    expect(await dbStatus(x.agencyId, x.owner.userId)).toBe('active');

    const selfPromote = await call(memberPatch, `${base}/members/${x.admin.userId}`, {
      method: 'PATCH',
      cookie: as,
      params: { ...params, userId: x.admin.userId },
      body: { role: 'owner' },
    });
    expect(selfPromote.status).toBe(403);
    expect(await dbRole(x.agencyId, x.admin.userId)).toBe('admin');
  });

  it('can invite agents and admins, change an agent to admin, remove an agent and rename', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'admin-powers');
    const base = `/api/agencies/${x.agencyId}`;
    const params = { agencyId: x.agencyId };
    const as = cookie(x.admin);
    expect((await createInvite(x, x.admin, 'agent', 'a1@example.com')).status).toBe(201);
    expect((await createInvite(x, x.admin, 'admin', 'a2@example.com')).status).toBe(201);
    const change = await call(memberPatch, `${base}/members/${x.agent.userId}`, {
      method: 'PATCH',
      cookie: as,
      params: { ...params, userId: x.agent.userId },
      body: { role: 'admin' },
    });
    expect(change.status).toBe(200);
    expect(await dbRole(x.agencyId, x.agent.userId)).toBe('admin');
    const rename = await call(agencyPatch, base, {
      method: 'PATCH',
      cookie: as,
      params,
      body: { name: '  Renamed By Admin ' },
    });
    expect(rename.status).toBe(200);
    expect(await dbName(x.agencyId)).toBe('Renamed By Admin');
    const remove = await call(memberDelete, `${base}/members/${x.agent.userId}`, {
      method: 'DELETE',
      cookie: as,
      params: { ...params, userId: x.agent.userId },
    });
    expect(remove.status).toBe(204);
    expect(await dbStatus(x.agencyId, x.agent.userId)).toBe('removed');
  });
});

describe('B4: the last owner cannot be removed or demoted through the API', () => {
  it('refuses to remove the only owner and to demote them', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'last-owner');
    const base = `/api/agencies/${x.agencyId}`;
    const params = { agencyId: x.agencyId };
    const params2 = { ...params, userId: x.owner.userId };
    const remove = await call(memberDelete, `${base}/members/${x.owner.userId}`, {
      method: 'DELETE',
      cookie: cookie(x.owner),
      params: params2,
    });
    expect(remove.status).toBe(409);
    expect(errorOf(remove).code).toBe('last_owner');
    const demote = await call(memberPatch, `${base}/members/${x.owner.userId}`, {
      method: 'PATCH',
      cookie: cookie(x.owner),
      params: params2,
      body: { role: 'admin' },
    });
    expect([403, 409]).toContain(demote.status);
    expect(await dbRole(x.agencyId, x.owner.userId)).toBe('owner');
    expect(await dbStatus(x.agencyId, x.owner.userId)).toBe('active');
  });

  it('a second owner lets one be demoted, and then the remaining owner is protected', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'two-owners');
    const base = `/api/agencies/${x.agencyId}`;
    const params = { agencyId: x.agencyId };
    const promote = await call(memberPatch, `${base}/members/${x.admin.userId}`, {
      method: 'PATCH',
      cookie: cookie(x.owner),
      params: { ...params, userId: x.admin.userId },
      body: { role: 'owner' },
    });
    expect(promote.status).toBe(200);
    // The new owner demotes the original one: allowed, two owners existed.
    const demote = await call(memberPatch, `${base}/members/${x.owner.userId}`, {
      method: 'PATCH',
      cookie: cookie(x.admin),
      params: { ...params, userId: x.owner.userId },
      body: { role: 'agent' },
    });
    expect(demote.status).toBe(200);
    // Now x.admin is the only owner and cannot be removed, even by themselves.
    const remove = await call(memberDelete, `${base}/members/${x.admin.userId}`, {
      method: 'DELETE',
      cookie: cookie(x.admin),
      params: { ...params, userId: x.admin.userId },
    });
    expect(remove.status).toBe(409);
    expect(errorOf(remove).code).toBe('last_owner');
    // And the demoted owner can no longer remove or demote anyone.
    const blocked = await call(memberDelete, `${base}/members/${x.admin.userId}`, {
      method: 'DELETE',
      cookie: cookie(x.owner),
      params: { ...params, userId: x.admin.userId },
    });
    expect(blocked.status).toBe(403);
    expect(await dbRole(x.agencyId, x.admin.userId)).toBe('owner');
  });
});

describe('B3: outsiders get 403 on every agency route, with a still-valid session cookie', () => {
  async function everyAgencyRoute(team: Team, as: string, label: string): Promise<void> {
    const inviteId = '00000000-0000-4000-8000-0000000000aa';
    const routes = authedRoutes({
      agencyId: team.agencyId,
      userId: team.agent.userId,
      inviteId,
    }).filter((r) => r.agencyScoped);
    expect(routes.length).toBeGreaterThanOrEqual(14);
    let reference: string | undefined;
    for (const r of routes) {
      const res = await call(r.handler, r.path, {
        method: r.method,
        cookie: as,
        params: r.params,
        body: r.body,
      });
      expect(res.status, `${label}: ${r.name}`).toBe(403);
      expect(errorOf(res).code, `${label}: ${r.name}`).toBe('forbidden');
      // The same body for every route and every kind of outsider: nothing about the agency leaks.
      reference ??= res.text;
      expect(res.text, `${label}: ${r.name}`).toBe(reference);
      expect(res.setCookies, `${label}: ${r.name}`).toEqual([]);
    }
  }

  it('a member of another agency', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'outsider-target');
    const other = await makeAgency(h.db, 'outsider-home');
    await everyAgencyRoute(x, cookie(other.owner), 'other agency owner');
    expect(await dbName(x.agencyId)).toBe('Agency outsider-target');
  });

  it('a user with no membership at all', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'nobody-target');
    const nobody = await makeUser(h.db, 'nobody');
    await everyAgencyRoute(x, cookie(nobody), 'no membership');
  });

  it('a removed member, on reads and on writes, after the removal', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'removed-target');
    const agentCookie = cookie(x.agent);
    // Works before the removal ...
    const before = await call(membersGet, `/api/agencies/${x.agencyId}/members`, {
      cookie: agentCookie,
      params: { agencyId: x.agencyId },
    });
    expect(before.status).toBe(200);
    // ... the owner removes them through the API ...
    const removal = await call(
      memberDelete,
      `/api/agencies/${x.agencyId}/members/${x.agent.userId}`,
      {
        method: 'DELETE',
        cookie: cookie(x.owner),
        params: { agencyId: x.agencyId, userId: x.agent.userId },
      },
    );
    expect(removal.status).toBe(204);
    // ... and the very same cookie is refused everywhere.
    await everyAgencyRoute(x, agentCookie, 'removed member');
    const me = await call(
      authedRoutes({ agencyId: x.agencyId, userId: x.agent.userId, inviteId: x.agencyId })[0]
        ?.handler,
      '/api/me',
      {
        cookie: agentCookie,
      },
    );
    expect(me.status).toBe(200);
    expect((me.json as { memberships: unknown[] }).memberships).toEqual([]);
  });

  it('an agency id that does not exist looks the same as one the user may not see', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'ghost-source');
    const ghost = '00000000-0000-4000-8000-00000000dead';
    const real = await call(agencyGet, `/api/agencies/${x.agencyId}`, {
      cookie: cookie(await makeUser(h.db, 'peek')),
      params: { agencyId: x.agencyId },
    });
    const none = await call(agencyGet, `/api/agencies/${ghost}`, {
      cookie: cookie(await makeUser(h.db, 'peek2')),
      params: { agencyId: ghost },
    });
    expect(real.status).toBe(none.status);
    expect(real.text).toBe(none.text);
  });

  it('a malformed agency id is a 400, not a database error', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'malformed');
    for (const id of ['not-a-uuid', "1' or '1'='1", '../../etc/passwd', '%00']) {
      const res = await call(agencyGet, `/api/agencies/${id}`, {
        cookie: cookie(x.owner),
        params: { agencyId: id },
      });
      expect(res.status, id).toBe(400);
      expect(errorOf(res).code).toBe('invalid_input');
    }
  });
});

describe('role and agency never come from the client', () => {
  it('ignores role-like headers and refuses unknown body fields', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'client-claims');
    const base = `/api/agencies/${x.agencyId}`;
    const res = await call(invitesPost, `${base}/invites`, {
      method: 'POST',
      cookie: cookie(x.agent),
      params: { agencyId: x.agencyId },
      body: { email: 'x@example.com', role: 'agent' },
      headers: { 'X-Role': 'owner', 'X-Agency-Role': 'owner', 'X-User-Id': x.owner.userId },
    });
    expect(res.status).toBe(403);
    const withExtra = await call(memberPatch, `${base}/members/${x.agent.userId}`, {
      method: 'PATCH',
      cookie: cookie(x.owner),
      params: { agencyId: x.agencyId, userId: x.agent.userId },
      body: { role: 'admin', actorRole: 'owner', agencyId: x.agencyId },
    });
    expect(withExtra.status).toBe(400);
    expect(await dbRole(x.agencyId, x.agent.userId)).toBe('agent');
  });
});
