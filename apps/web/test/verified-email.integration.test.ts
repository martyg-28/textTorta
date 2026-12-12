import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, makeAgency, makeUser } from '../../../packages/core/test/helpers';
import { GET as membersGet } from '../app/api/agencies/[agencyId]/members/route';
import { GET as meGet } from '../app/api/me/route';
import { call, startHarness, type ApiHarness } from './harness';

let h: ApiHarness;

beforeAll(async () => {
  h = await startHarness({ idp: true });
});

afterAll(async () => {
  await h.close();
});

const me = async (cookie: string) =>
  (await call(meGet, '/api/me', { cookie })).json as {
    user: { id: string; email: string; emailVerified: boolean };
  };

describe('G6: signing in with an unverified address keeps the verified one', () => {
  it('a later sign-in whose token carries a different, unverified address changes nothing', async () => {
    const sub = 'verified-then-unverified';
    const first = await h.signIn({ sub, email: 'Real.Person@Example.com', emailVerified: true });
    expect(first.callback.status).toBe(302);
    expect(await me(first.cookie)).toMatchObject({
      user: { email: 'real.person@example.com', emailVerified: true },
    });

    const second = await h.signIn({ sub, email: 'someone.else@example.com', emailVerified: false });
    expect(second.callback.status).toBe(302);
    const after = await me(second.cookie);
    expect(after.user).toMatchObject({ email: 'real.person@example.com', emailVerified: true });
    expect(after.user.id).toBe((await me(first.cookie)).user.id);
  });

  it('a token that is unverified from the start is reported as unverified', async () => {
    const result = await h.signIn({
      sub: 'always-unverified',
      email: 'never.verified@example.com',
      emailVerified: false,
    });
    expect(await me(result.cookie)).toMatchObject({
      user: { email: 'never.verified@example.com', emailVerified: false },
    });
  });
});

describe('G6: the members API returns emailVerified', () => {
  it('flags each member', async () => {
    const a = await makeAgency(h.db, 'members-verified');
    const unverified = await makeUser(h.db, 'members-unverified', false);
    await addMember(h.t.ownerUrl, a.agencyId, unverified.userId, 'agent');
    const res = await call(membersGet, `/api/agencies/${a.agencyId}/members`, {
      cookie: h.cookieFor(a.owner.userId),
      params: { agencyId: a.agencyId },
    });
    expect(res.status).toBe(200);
    const members = (res.json as { members: { userId: string; emailVerified: boolean }[] }).members;
    expect(Object.fromEntries(members.map((m) => [m.userId, m.emailVerified]))).toEqual({
      [a.owner.userId]: true,
      [unverified.userId]: false,
    });
  });
});
