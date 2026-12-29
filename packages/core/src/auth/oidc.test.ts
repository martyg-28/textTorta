import { createLocalJWKSet, exportJWK, exportSPKI, generateKeyPair, SignJWT } from 'jose';
import type { JWK, JWTPayload } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { AuthError } from './errors';
import { OidcClient, parseEmailVerified, type FetchLike, type OidcClientOptions } from './oidc';
import { readFlow } from './session';

const ISSUER = 'https://idp.example.com/pool';
const CLIENT_ID = 'client-123';
const SECRET = 's'.repeat(32);
const NOW = new Date('2026-03-01T12:00:00Z');
const nowSec = Math.floor(NOW.getTime() / 1000);

const DISCOVERY = {
  issuer: ISSUER,
  authorization_endpoint: 'https://idp.example.com/oauth2/authorize',
  token_endpoint: 'https://idp.example.com/oauth2/token',
  jwks_uri: 'https://idp.example.com/pool/jwks.json',
};

type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;
let rsa: KeyPair;
let ec: KeyPair;
let rogue: KeyPair;
let jwks: { keys: JWK[] };

beforeAll(async () => {
  rsa = await generateKeyPair('RS256', { extractable: true });
  ec = await generateKeyPair('ES256', { extractable: true });
  rogue = await generateKeyPair('RS256', { extractable: true });
  jwks = {
    keys: [
      { ...(await exportJWK(rsa.publicKey)), kid: 'rsa-1', alg: 'RS256', use: 'sig' },
      { ...(await exportJWK(ec.publicKey)), kid: 'ec-1', alg: 'ES256', use: 'sig' },
    ],
  };
});

/** Claims for a token; an override set to undefined removes the claim. */
function claims(overrides: Record<string, unknown> = {}): JWTPayload {
  const merged = {
    sub: 'user-sub-1',
    email: 'Person@Example.com',
    email_verified: true,
    nonce: 'the-nonce',
    ...overrides,
  };
  return Object.fromEntries(
    Object.entries(merged).filter(([, v]) => v !== undefined),
  ) as JWTPayload;
}

async function sign(
  payload: JWTPayload,
  options: {
    key?: KeyPair['privateKey'];
    alg?: string;
    kid?: string;
    issuer?: string | null;
    audience?: string | string[] | null;
    expiresIn?: number;
    issuedAt?: number;
  } = {},
): Promise<string> {
  const jwt = new SignJWT(payload)
    .setProtectedHeader({ alg: options.alg ?? 'RS256', kid: options.kid ?? 'rsa-1' })
    .setIssuedAt(options.issuedAt ?? nowSec - 10)
    .setExpirationTime(options.expiresIn ?? nowSec + 600);
  if (options.issuer !== null) jwt.setIssuer(options.issuer ?? ISSUER);
  if (options.audience !== null) jwt.setAudience(options.audience ?? CLIENT_ID);
  return jwt.sign(options.key ?? rsa.privateKey);
}

interface Recorded {
  url: string;
  init: RequestInit | undefined;
}

function makeClient(
  overrides: Partial<OidcClientOptions['config']> = {},
  handler?: (url: string, init: RequestInit | undefined) => Response | undefined,
): { client: OidcClient; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetchStub: FetchLike = (url, init) => {
    calls.push({ url, init });
    const custom = handler?.(url, init);
    if (custom) return Promise.resolve(custom);
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return Promise.resolve(Response.json(DISCOVERY));
    }
    return Promise.resolve(new Response('not found', { status: 404 }));
  };
  const client = new OidcClient({
    config: {
      issuer: ISSUER,
      clientId: CLIENT_ID,
      clientSecret: undefined,
      redirectUri: 'https://app.example.com/api/auth/callback',
      sessionSecret: SECRET,
      strict: false,
      logoutUrl: undefined,
      ...overrides,
    },
    fetch: fetchStub,
    keyResolver: () => createLocalJWKSet(jwks),
    now: () => NOW,
  });
  return { client, calls };
}

const reject = async (p: Promise<unknown>): Promise<AuthError> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof AuthError) return e;
    throw e;
  }
  throw new Error('expected an AuthError');
};

describe('ID token verification', () => {
  it('accepts a valid RS256 token and reads sub, email and email_verified', async () => {
    const { client } = makeClient();
    expect(await client.verifyIdToken(await sign(claims()), 'the-nonce')).toEqual({
      issuer: ISSUER,
      subject: 'user-sub-1',
      email: 'Person@Example.com',
      emailVerified: true,
    });
  });

  it('accepts a valid ES256 token', async () => {
    const { client } = makeClient();
    const token = await sign(claims(), { key: ec.privateKey, alg: 'ES256', kid: 'ec-1' });
    expect((await client.verifyIdToken(token, 'the-nonce')).subject).toBe('user-sub-1');
  });

  it('rejects an expired token', async () => {
    const { client } = makeClient();
    const token = await sign(claims(), { expiresIn: nowSec - 60, issuedAt: nowSec - 3600 });
    expect((await reject(client.verifyIdToken(token, 'the-nonce'))).code).toBe('invalid_token');
  });

  it('tolerates a few seconds of clock skew but not more', async () => {
    const { client } = makeClient();
    const slightly = await sign(claims(), { expiresIn: nowSec - 3, issuedAt: nowSec - 600 });
    await expect(client.verifyIdToken(slightly, 'the-nonce')).resolves.toBeDefined();
    const long = await sign(claims(), { expiresIn: nowSec - 30, issuedAt: nowSec - 600 });
    await reject(client.verifyIdToken(long, 'the-nonce'));
  });

  it('rejects a token issued in the future', async () => {
    const { client } = makeClient();
    const token = await sign(claims(), { issuedAt: nowSec + 3600, expiresIn: nowSec + 7200 });
    await reject(client.verifyIdToken(token, 'the-nonce'));
  });

  it('rejects the wrong issuer and a missing issuer', async () => {
    const { client } = makeClient();
    await reject(
      client.verifyIdToken(
        await sign(claims(), { issuer: 'https://evil.example/pool' }),
        'the-nonce',
      ),
    );
    await reject(client.verifyIdToken(await sign(claims(), { issuer: null }), 'the-nonce'));
  });

  it('rejects the wrong audience and a missing audience', async () => {
    const { client } = makeClient();
    await reject(
      client.verifyIdToken(await sign(claims(), { audience: 'other-client' }), 'the-nonce'),
    );
    await reject(client.verifyIdToken(await sign(claims(), { audience: null }), 'the-nonce'));
  });

  describe('G7: aud and azp', () => {
    const accepts = async (payload: JWTPayload, audience?: string | string[]) => {
      const { client } = makeClient();
      const token = await sign(payload, audience === undefined ? {} : { audience });
      await expect(client.verifyIdToken(token, 'the-nonce')).resolves.toMatchObject({
        subject: 'user-sub-1',
      });
    };
    const rejects = async (payload: JWTPayload, audience?: string | string[]) => {
      const { client } = makeClient();
      const token = await sign(payload, audience === undefined ? {} : { audience });
      await reject(client.verifyIdToken(token, 'the-nonce'));
    };

    it('a single audience without azp is accepted', () => accepts(claims()));
    it('a single audience with azp equal to the client id is accepted', () =>
      accepts(claims({ azp: CLIENT_ID })));
    it('a single audience with a different azp is rejected', () =>
      rejects(claims({ azp: 'someone-else' })));
    it('a one-element audience array without azp is accepted', () =>
      accepts(claims(), [CLIENT_ID]));
    it('several audiences without azp are rejected', () =>
      rejects(claims(), [CLIENT_ID, 'other-api']));
    it('several audiences with azp equal to the client id are accepted', () =>
      accepts(claims({ azp: CLIENT_ID }), [CLIENT_ID, 'other-api']));
    it('several audiences with a different azp are rejected', () =>
      rejects(claims({ azp: 'other-api' }), [CLIENT_ID, 'other-api']));
    it('several audiences with an azp that is not a string are rejected', () =>
      rejects(claims({ azp: 7 }), [CLIENT_ID, 'other-api']));
    it('an azp that is not a string is rejected even with one audience', () =>
      rejects(claims({ azp: [CLIENT_ID] })));
  });

  it('rejects the wrong nonce and a missing nonce', async () => {
    const { client } = makeClient();
    await reject(client.verifyIdToken(await sign(claims()), 'another-nonce'));
    await reject(client.verifyIdToken(await sign(claims({ nonce: undefined })), 'the-nonce'));
  });

  it('rejects an unsigned token with alg none', async () => {
    const { client } = makeClient();
    const b64 = (o: object): string => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = `${b64({ alg: 'none', typ: 'JWT', kid: 'rsa-1' })}.${b64({
      ...claims(),
      iss: ISSUER,
      aud: CLIENT_ID,
      iat: nowSec,
      exp: nowSec + 600,
    })}.`;
    expect((await reject(client.verifyIdToken(unsigned, 'the-nonce'))).code).toBe('invalid_token');
    await reject(client.verifyIdToken(unsigned.slice(0, -1), 'the-nonce'));
  });

  it('rejects an HS256 token signed with the public key as the HMAC secret', async () => {
    const { client } = makeClient();
    const pem = await exportSPKI(rsa.publicKey);
    for (const secret of [
      new TextEncoder().encode(pem),
      Buffer.from(JSON.stringify(jwks.keys[0])),
    ]) {
      const token = await new SignJWT(claims())
        .setProtectedHeader({ alg: 'HS256', kid: 'rsa-1' })
        .setIssuer(ISSUER)
        .setAudience(CLIENT_ID)
        .setIssuedAt(nowSec)
        .setExpirationTime(nowSec + 600)
        .sign(secret);
      expect((await reject(client.verifyIdToken(token, 'the-nonce'))).code).toBe('invalid_token');
    }
  });

  it('rejects other algorithms even when the signature is valid', async () => {
    const { client } = makeClient();
    const ps = await generateKeyPair('PS256');
    const token = await sign(claims(), { key: ps.privateKey, alg: 'PS256' });
    await reject(client.verifyIdToken(token, 'the-nonce'));
  });

  it('rejects an unknown kid', async () => {
    const { client } = makeClient();
    await reject(client.verifyIdToken(await sign(claims(), { kid: 'no-such-key' }), 'the-nonce'));
  });

  it('rejects a token signed by a key the provider does not publish, under a published kid', async () => {
    const { client } = makeClient();
    await reject(
      client.verifyIdToken(await sign(claims(), { key: rogue.privateKey }), 'the-nonce'),
    );
  });

  it('rejects a token whose payload was altered after signing', async () => {
    const { client } = makeClient();
    const [h, , s] = (await sign(claims())).split('.');
    const forged = Buffer.from(
      JSON.stringify({
        ...claims({ sub: 'admin' }),
        iss: ISSUER,
        aud: CLIENT_ID,
        iat: nowSec,
        exp: nowSec + 600,
      }),
    ).toString('base64url');
    await reject(client.verifyIdToken(`${h}.${forged}.${s}`, 'the-nonce'));
  });

  it('rejects malformed input', async () => {
    const { client } = makeClient();
    for (const t of ['', 'a.b', 'a.b.c', 'x'.repeat(100)])
      await reject(client.verifyIdToken(t, 'n'));
  });

  it('rejects a token without sub or without email, and an access token', async () => {
    const { client } = makeClient();
    await reject(client.verifyIdToken(await sign(claims({ sub: undefined })), 'the-nonce'));
    await reject(client.verifyIdToken(await sign(claims({ sub: '' })), 'the-nonce'));
    await reject(client.verifyIdToken(await sign(claims({ email: undefined })), 'the-nonce'));
    await reject(client.verifyIdToken(await sign(claims({ email: 42 })), 'the-nonce'));
    await reject(client.verifyIdToken(await sign(claims({ token_use: 'access' })), 'the-nonce'));
    await expect(
      client.verifyIdToken(await sign(claims({ token_use: 'id' })), 'the-nonce'),
    ).resolves.toBeDefined();
  });

  it('treats a missing email_verified as false', async () => {
    const { client } = makeClient();
    const id = await client.verifyIdToken(
      await sign(claims({ email_verified: undefined })),
      'the-nonce',
    );
    expect(id.emailVerified).toBe(false);
  });

  it.each([
    [true, true],
    ['true', true],
    [false, false],
    ['false', false],
    ['True', false],
    ['TRUE', false],
    ['1', false],
    [1, false],
    ['yes', false],
    [null, false],
    [undefined, false],
    [{}, false],
    [['true'], false],
  ])('reads email_verified %j as %s', async (raw, expected) => {
    expect(parseEmailVerified(raw)).toBe(expected);
    const { client } = makeClient();
    const id = await client.verifyIdToken(await sign(claims({ email_verified: raw })), 'the-nonce');
    expect(id.emailVerified).toBe(expected);
  });
});

describe('discovery', () => {
  it('reads <issuer>/.well-known/openid-configuration once and caches it', async () => {
    const { client, calls } = makeClient();
    await client.discover();
    await client.discover();
    await Promise.all([client.discover(), client.discover()]);
    expect(calls.map((c) => c.url)).toEqual([`${ISSUER}/.well-known/openid-configuration`]);
  });

  it('refuses a document whose issuer differs from the configured one', async () => {
    const { client } = makeClient({}, (url) =>
      url.endsWith('openid-configuration')
        ? Response.json({ ...DISCOVERY, issuer: 'https://other.example.com' })
        : undefined,
    );
    expect((await reject(client.discover())).code).toBe('provider_misconfigured');
  });

  it('refuses plain-http endpoints in production and anywhere that is not loopback', async () => {
    const insecure = (url: string): Response | undefined =>
      url.endsWith('openid-configuration')
        ? Response.json({ ...DISCOVERY, token_endpoint: 'http://idp.example.com/token' })
        : undefined;
    expect((await reject(makeClient({}, insecure).client.discover())).code).toBe(
      'provider_misconfigured',
    );
  });

  it('allows an http endpoint on the loopback issuer outside production only', async () => {
    const issuer = 'http://127.0.0.1:4010';
    const doc = {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/jwks`,
      end_session_endpoint: `${issuer}/logout`,
    };
    const handler = (url: string): Response | undefined =>
      url === `${issuer}/.well-known/openid-configuration` ? Response.json(doc) : undefined;
    expect(
      (await makeClient({ issuer, strict: false }, handler).client.discover()).tokenEndpoint,
    ).toBe(`${issuer}/token`);
    expect(
      (await reject(makeClient({ issuer, strict: true }, handler).client.discover())).code,
    ).toBe('provider_misconfigured');
  });

  it('reports a provider outage and a malformed document', async () => {
    const down = makeClient({}, () => new Response('', { status: 503 }));
    expect((await reject(down.client.discover())).code).toBe('provider_unavailable');
    const bad = makeClient({}, () => new Response('<html>', { status: 200 }));
    expect((await reject(bad.client.discover())).code).toBe('provider_unavailable');
    const missing = makeClient({}, () => Response.json({ issuer: ISSUER }));
    expect((await reject(missing.client.discover())).code).toBe('provider_misconfigured');
  });

  it('builds an end-session URL only when the provider advertises one', async () => {
    expect(await makeClient().client.endSessionUrl('https://app.example.com')).toBeNull();
    const withLogout = makeClient({}, (url) =>
      url.endsWith('openid-configuration')
        ? Response.json({ ...DISCOVERY, end_session_endpoint: 'https://idp.example.com/logout' })
        : undefined,
    );
    const url = new URL((await withLogout.client.endSessionUrl('https://app.example.com')) ?? '');
    expect(url.origin + url.pathname).toBe('https://idp.example.com/logout');
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.searchParams.get('post_logout_redirect_uri')).toBe('https://app.example.com');
  });
});

describe('G2: sign-out URL precedence', () => {
  const CONFIGURED = 'https://tt-app.auth.us-east-1.amazoncognito.com/logout';
  const advertised = (url: string) =>
    url.endsWith('openid-configuration')
      ? Response.json({ ...DISCOVERY, end_session_endpoint: 'https://idp.example.com/logout' })
      : undefined;

  it('uses AUTH_LOGOUT_URL with client_id and logout_uri, without any discovery call', async () => {
    const { client, calls } = makeClient({ logoutUrl: CONFIGURED });
    const url = new URL((await client.endSessionUrl('https://app.example.com')) ?? '');
    expect(url.origin + url.pathname).toBe(CONFIGURED);
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.searchParams.get('logout_uri')).toBe('https://app.example.com');
    expect(calls).toEqual([]);
  });

  it('prefers AUTH_LOGOUT_URL over an advertised end_session_endpoint', async () => {
    const { client } = makeClient({ logoutUrl: CONFIGURED }, advertised);
    const url = new URL((await client.endSessionUrl('https://app.example.com')) ?? '');
    expect(url.origin).toBe('https://tt-app.auth.us-east-1.amazoncognito.com');
  });

  it('sends Auth0 /v2/logout the return address as returnTo', async () => {
    const { client } = makeClient({ logoutUrl: 'https://tenant.eu.auth0.com/v2/logout' });
    const url = new URL((await client.endSessionUrl('https://app.example.com')) ?? '');
    expect(url.searchParams.get('returnTo')).toBe('https://app.example.com');
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
  });

  it('falls back to the advertised end_session_endpoint, then to local only', async () => {
    const adv = makeClient({ logoutUrl: undefined }, advertised);
    expect(await adv.client.endSessionUrl('https://app.example.com')).toContain(
      'https://idp.example.com/logout?',
    );
    expect(await makeClient().client.endSessionUrl('https://app.example.com')).toBeNull();
  });

  it('keeps query parameters already on the configured URL and overrides ours', async () => {
    const { client } = makeClient({ logoutUrl: `${CONFIGURED}?client_id=evil&x=1` });
    const url = new URL((await client.endSessionUrl('https://app.example.com')) ?? '');
    expect(url.searchParams.getAll('client_id')).toEqual([CLIENT_ID]);
    expect(url.searchParams.get('x')).toBe('1');
  });
});

describe('authorization code flow with PKCE', () => {
  it('builds an authorize URL with S256 PKCE, state and nonce, and seals the secrets in a cookie', async () => {
    const { client } = makeClient();
    const { url, flowCookie } = await client.startAuthorization('/team');
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe(DISCOVERY.authorization_endpoint);
    expect(u.searchParams.get('response_type')).toBe('code');
    expect(u.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(u.searchParams.get('redirect_uri')).toBe('https://app.example.com/api/auth/callback');
    expect(u.searchParams.get('scope')).toBe('openid email');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    const flow = readFlow(flowCookie, SECRET, NOW);
    expect(flow?.returnTo).toBe('/team');
    expect(u.searchParams.get('state')).toBe(flow?.state);
    expect(u.searchParams.get('nonce')).toBe(flow?.nonce);
    // The verifier is not in the URL, only its challenge.
    expect(url).not.toContain(flow?.codeVerifier ?? 'x');
    expect(u.searchParams.get('code_challenge')).toHaveLength(43);
    expect(flowCookie).not.toContain(flow?.state ?? 'x');
  });

  it('uses fresh state, nonce and verifier each time, and an off-site return path becomes /', async () => {
    const { client } = makeClient();
    const a = readFlow(
      (await client.startAuthorization('https://evil.example')).flowCookie,
      SECRET,
      NOW,
    );
    const b = readFlow((await client.startAuthorization(undefined)).flowCookie, SECRET, NOW);
    expect(a?.returnTo).toBe('/');
    expect(
      new Set([a?.state, b?.state, a?.nonce, b?.nonce, a?.codeVerifier, b?.codeVerifier]).size,
    ).toBe(6);
  });

  async function started(client: OidcClient) {
    const { flowCookie } = await client.startAuthorization('/team');
    const flow = readFlow(flowCookie, SECRET, NOW);
    if (flow === null) throw new Error('no flow');
    return flow;
  }

  it('exchanges the code with the PKCE verifier and verifies the token and nonce', async () => {
    const { client } = makeClient();
    const flow = await started(client);
    const idToken = await sign(claims({ nonce: flow.nonce }));
    const exchanging = makeClient({ clientSecret: 'cs-secret' }, (url) =>
      url === DISCOVERY.token_endpoint ? Response.json({ id_token: idToken }) : undefined,
    );
    const identity = await exchanging.client.completeAuthorization(
      { code: 'abc', state: flow.state },
      flow,
    );
    expect(identity.subject).toBe('user-sub-1');
    const post = exchanging.calls.find((c) => c.url === DISCOVERY.token_endpoint);
    const body = new URLSearchParams(String(post?.init?.body));
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code')).toBe('abc');
    expect(body.get('code_verifier')).toBe(flow.codeVerifier);
    expect(body.get('redirect_uri')).toBe('https://app.example.com/api/auth/callback');
    const headers = post?.init?.headers as Record<string, string>;
    expect(headers.authorization).toBe(
      `Basic ${Buffer.from(`${CLIENT_ID}:cs-secret`).toString('base64')}`,
    );
  });

  it('sends no Authorization header for a public client', async () => {
    const m = makeClient();
    const flow = await started(m.client);
    const idToken = await sign(claims({ nonce: flow.nonce }));
    const c = makeClient({}, (url) =>
      url === DISCOVERY.token_endpoint ? Response.json({ id_token: idToken }) : undefined,
    );
    await c.client.completeAuthorization({ code: 'abc', state: flow.state }, flow);
    const post = c.calls.find((x) => x.url === DISCOVERY.token_endpoint);
    expect((post?.init?.headers as Record<string, string>).authorization).toBeUndefined();
  });

  it('rejects a state that does not match the flow, and a missing code or state', async () => {
    const { client } = makeClient();
    const flow = await started(client);
    for (const params of [
      { code: 'abc', state: 'forged' },
      { code: 'abc', state: null },
      { code: null, state: flow.state },
      { code: '', state: flow.state },
    ]) {
      expect((await reject(client.completeAuthorization(params, flow))).code).toBe(
        'invalid_callback',
      );
    }
  });

  it('rejects an ID token whose nonce is not the one in the flow', async () => {
    const m = makeClient();
    const flow = await started(m.client);
    const replayed = await sign(claims({ nonce: 'someone-elses-nonce' }));
    const c = makeClient({}, (url) =>
      url === DISCOVERY.token_endpoint ? Response.json({ id_token: replayed }) : undefined,
    );
    expect(
      (await reject(c.client.completeAuthorization({ code: 'abc', state: flow.state }, flow))).code,
    ).toBe('invalid_token');
  });

  it('maps a rejected code to invalid_callback, an outage to provider_unavailable, and a missing token', async () => {
    const m = makeClient();
    const flow = await started(m.client);
    const run = (res: Response) =>
      makeClient({}, (url) =>
        url === DISCOVERY.token_endpoint ? res : undefined,
      ).client.completeAuthorization({ code: 'abc', state: flow.state }, flow);
    expect(
      (await reject(run(Response.json({ error: 'invalid_grant' }, { status: 400 })))).code,
    ).toBe('invalid_callback');
    expect((await reject(run(new Response('', { status: 502 })))).code).toBe(
      'provider_unavailable',
    );
    expect((await reject(run(Response.json({ access_token: 'x' })))).code).toBe('invalid_token');
  });
});
