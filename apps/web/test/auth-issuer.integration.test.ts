import { OidcClient } from '@texttorta/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GET as callbackGet } from '../app/api/auth/callback/route';
import { GET as loginGet } from '../app/api/auth/login/route';
import { installApp } from '../lib/app';
import { createFakeIdp, type FakeIdp } from './fake-idp';
import { withClient } from '../../../packages/core/test/helpers';
import { call, cookiePair, startHarness, type ApiHarness } from './harness';

const WHO = { sub: 'shared-sub', email: 'shared.sub@example.com', emailVerified: true };
let h: ApiHarness;

beforeAll(async () => {
  h = await startHarness({ idp: await createFakeIdp({ issuer: 'https://a.example.test/pool' }) });
});

afterAll(async () => {
  await h.close();
});

/** Point the running application at another provider and sign in there. */
async function signInThrough(idp: FakeIdp): Promise<void> {
  installApp({
    ...h.app,
    oidc: new OidcClient({
      config: { ...h.app.auth, issuer: idp.issuer },
      fetch: idp.fetch,
      keyResolver: idp.keyResolver,
    }),
  });
  const login = await call(loginGet, '/api/auth/login', { base: h.baseUrl });
  const flow = login.setCookies.find((c) => c.startsWith(`${h.names.flow}=`)) ?? '';
  const authorize = new URL(login.headers.get('location') ?? '');
  const code = idp.mint(WHO, authorize.searchParams.get('nonce') ?? '');
  const state = authorize.searchParams.get('state') ?? '';
  const done = await call(
    callbackGet,
    `/api/auth/callback?code=${code}&state=${encodeURIComponent(state)}`,
    { base: h.baseUrl, cookie: cookiePair(flow) },
  );
  expect([done.status, done.headers.get('location')]).toEqual([302, '/']);
}

describe('sign-in keys users on the issuer and the subject', () => {
  it('the same sub from another issuer is another user', async () => {
    await signInThrough(h.idp as FakeIdp);
    await signInThrough(await createFakeIdp({ issuer: 'https://b.example.test/pool' }));
    const { rows } = await withClient(h.t.ownerUrl, (c) =>
      c.query('select auth_issuer from users where auth_subject = $1 order by auth_issuer', [
        WHO.sub,
      ]),
    );
    expect(rows).toEqual([
      { auth_issuer: 'https://a.example.test/pool' },
      { auth_issuer: 'https://b.example.test/pool' },
    ]);
  });
});
