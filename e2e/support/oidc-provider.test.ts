import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthError, OidcClient, readFlow } from '../../packages/core/src/auth';
import { startTestOidcProvider, type TestOidcProvider } from './oidc-provider';

const SECRET = 'z'.repeat(32);
const REDIRECT = 'http://127.0.0.1:3999/api/auth/callback';
let provider: TestOidcProvider;
let client: OidcClient;

beforeAll(async () => {
  provider = await startTestOidcProvider({
    clientId: 'e2e-client',
    clientSecret: 'e2e-secret',
    redirectUris: [REDIRECT],
    postLogoutRedirectUris: ['http://127.0.0.1:3999'],
    users: [
      { sub: 'u-1', email: 'one@example.com', emailVerified: true },
      { sub: 'u-2', email: 'two@example.com', emailVerified: 'true' },
      { sub: 'u-3', email: 'three@example.com', emailVerified: false },
      { sub: 'u-4', email: 'four@example.com' },
    ],
  });
  client = new OidcClient({
    config: {
      issuer: provider.issuer,
      clientId: 'e2e-client',
      clientSecret: 'e2e-secret',
      redirectUri: REDIRECT,
      logoutUrl: undefined,
      sessionSecret: SECRET,
      strict: false,
    },
  });
});

afterAll(async () => {
  await provider.close();
});

async function signIn(sub: string): Promise<ReturnType<OidcClient['completeAuthorization']>> {
  const { url, flowCookie } = await client.startAuthorization('/team');
  const flow = readFlow(flowCookie, SECRET);
  if (flow === null) throw new Error('flow');
  const picked = new URL(url);
  picked.searchParams.set('test_user', sub);
  const res = await fetch(picked, { redirect: 'manual' });
  expect(res.status).toBe(302);
  const back = new URL(res.headers.get('location') ?? '');
  expect(back.origin + back.pathname).toBe(REDIRECT);
  return client.completeAuthorization(
    { code: back.searchParams.get('code'), state: back.searchParams.get('state') },
    flow,
  );
}

describe('test OIDC provider speaks real OIDC to the core client', () => {
  it('serves discovery with an end-session endpoint', async () => {
    const meta = await client.discover();
    expect(meta.issuer).toBe(provider.issuer);
    expect(meta.endSessionEndpoint).toBe(`${provider.issuer}/logout`);
  });

  it('completes the PKCE flow for each kind of email_verified claim', async () => {
    expect(await signIn('u-1')).toMatchObject({ email: 'one@example.com', emailVerified: true });
    expect(await signIn('u-2')).toMatchObject({ emailVerified: true });
    expect(await signIn('u-3')).toMatchObject({ emailVerified: false });
    expect(await signIn('u-4')).toMatchObject({ emailVerified: false });
  });

  it('lists the seeded users on the authorize page', async () => {
    const { url } = await client.startAuthorization('/');
    const html = await (await fetch(url)).text();
    for (const email of ['one@example.com', 'two@example.com', 'three@example.com']) {
      expect(html).toContain(email);
    }
  });

  it('rejects an unregistered redirect_uri, a missing challenge and a reused code', async () => {
    const { url } = await client.startAuthorization('/');
    const bad = new URL(url);
    bad.searchParams.set('redirect_uri', 'http://evil.example/cb');
    expect((await fetch(bad, { redirect: 'manual' })).status).toBe(400);
    const noChallenge = new URL(url);
    noChallenge.searchParams.delete('code_challenge');
    expect((await fetch(noChallenge, { redirect: 'manual' })).status).toBe(302);

    const { url: u2, flowCookie } = await client.startAuthorization('/');
    const flow = readFlow(flowCookie, SECRET);
    const picked = new URL(u2);
    picked.searchParams.set('test_user', 'u-1');
    const back = new URL(
      (await fetch(picked, { redirect: 'manual' })).headers.get('location') ?? '',
    );
    const params = { code: back.searchParams.get('code'), state: back.searchParams.get('state') };
    if (flow === null) throw new Error('flow');
    await client.completeAuthorization(params, flow);
    await expect(client.completeAuthorization(params, flow)).rejects.toBeInstanceOf(AuthError);
  });

  it('rejects a code redeemed with the wrong PKCE verifier', async () => {
    const { url, flowCookie } = await client.startAuthorization('/');
    const flow = readFlow(flowCookie, SECRET);
    if (flow === null) throw new Error('flow');
    const picked = new URL(url);
    picked.searchParams.set('test_user', 'u-1');
    const back = new URL(
      (await fetch(picked, { redirect: 'manual' })).headers.get('location') ?? '',
    );
    await expect(
      client.completeAuthorization(
        { code: back.searchParams.get('code'), state: back.searchParams.get('state') },
        { ...flow, codeVerifier: 'x'.repeat(43) },
      ),
    ).rejects.toMatchObject({ code: 'invalid_callback' });
  });

  it('redirects end-session only to a registered address', async () => {
    const ok = await client.endSessionUrl('http://127.0.0.1:3999');
    expect((await fetch(ok ?? '', { redirect: 'manual' })).headers.get('location')).toBe(
      'http://127.0.0.1:3999',
    );
    const other = await client.endSessionUrl('http://evil.example');
    expect((await fetch(other ?? '', { redirect: 'manual' })).status).toBe(200);
  });

  it('refuses to start with TT_ENV=production', async () => {
    const previous = process.env.TT_ENV;
    process.env.TT_ENV = 'production';
    try {
      await expect(startTestOidcProvider({ clientId: 'x', redirectUris: [] })).rejects.toThrow(
        /production/,
      );
    } finally {
      if (previous === undefined) delete process.env.TT_ENV;
      else process.env.TT_ENV = previous;
    }
  });
});
