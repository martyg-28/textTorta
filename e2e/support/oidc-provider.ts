/**
 * TEST-ONLY OpenID Connect provider for integration and end-to-end tests.
 *
 * Standalone HTTP server: discovery, authorize (a page that lists the seeded test users), token, jwks and
 * end-session, signing RS256 ID tokens with a key generated at startup. It must never be imported by
 * apps/web, apps/worker, packages/core or packages/providers (guard test: e2e/guard.test.ts), and a process
 * with TT_ENV=production cannot use it as its issuer, because production accepts only an Amazon Cognito
 * issuer URL. It deliberately has no single sign-on session: every authorize shows the picker.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';

export interface TestOidcUser {
  sub: string;
  email: string;
  /** The raw claim value: `true`, `false`, the string `"true"`, or `undefined` to omit the claim. */
  emailVerified?: boolean | string | undefined;
}

export interface TestOidcProviderOptions {
  /** 0 picks a free port. */
  port?: number;
  host?: string;
  clientId: string;
  clientSecret?: string;
  redirectUris: readonly string[];
  /** Where end-session may send the browser back to. */
  postLogoutRedirectUris?: readonly string[];
  users?: readonly TestOidcUser[];
}

export interface TestOidcProvider {
  issuer: string;
  addUser(user: TestOidcUser): void;
  close(): Promise<void>;
}

interface PendingCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  nonce: string;
  user: TestOidcUser;
  expiresAt: number;
}

const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function send(res: ServerResponse, status: number, body: string, type = 'text/plain'): void {
  res.writeHead(status, {
    'content-type': `${type}; charset=utf-8`,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { location, 'cache-control': 'no-store' });
  res.end();
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > 100_000) throw new Error('body too large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export async function startTestOidcProvider(
  options: TestOidcProviderOptions,
): Promise<TestOidcProvider> {
  if (process.env.TT_ENV === 'production') {
    throw new Error('the test OIDC provider must never run with TT_ENV=production');
  }
  const host = options.host ?? '127.0.0.1';
  const users = new Map<string, TestOidcUser>((options.users ?? []).map((u) => [u.sub, u]));
  const codes = new Map<string, PendingCode>();
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const kid = randomBytes(8).toString('hex');
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' };

  let issuer = '';

  async function authorize(url: URL, res: ServerResponse): Promise<void> {
    const q = url.searchParams;
    const redirectUri = q.get('redirect_uri') ?? '';
    // Without a registered redirect_uri there is nowhere safe to send an error.
    if (q.get('client_id') !== options.clientId || !options.redirectUris.includes(redirectUri)) {
      send(res, 400, 'unknown client or redirect_uri');
      return;
    }
    const fail = (error: string): void => {
      const back = new URL(redirectUri);
      back.searchParams.set('error', error);
      const state = q.get('state');
      if (state !== null) back.searchParams.set('state', state);
      redirect(res, back.toString());
    };
    const challenge = q.get('code_challenge') ?? '';
    if (q.get('response_type') !== 'code') return fail('unsupported_response_type');
    if (q.get('code_challenge_method') !== 'S256' || challenge === '')
      return fail('invalid_request');
    const nonce = q.get('nonce') ?? '';
    const state = q.get('state') ?? '';
    const chosen = q.get('test_user');
    if (chosen === null) {
      const items = [...users.values()]
        .map((u) => {
          const next = new URL(url.toString());
          next.searchParams.set('test_user', u.sub);
          return `<li><a href="${escapeHtml(next.pathname + next.search)}">${escapeHtml(u.email)}</a></li>`;
        })
        .join('\n');
      send(
        res,
        200,
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Test sign-in</title></head>
<body><main><h1>Test identity provider</h1><p>Choose a test user to sign in as.</p><ul>${items}</ul></main></body></html>`,
        'text/html',
      );
      return;
    }
    const user = users.get(chosen);
    if (user === undefined) return fail('access_denied');
    const code = randomBytes(24).toString('base64url');
    codes.set(code, {
      clientId: options.clientId,
      redirectUri,
      challenge,
      nonce,
      user,
      expiresAt: Date.now() + 60_000,
    });
    const back = new URL(redirectUri);
    back.searchParams.set('code', code);
    back.searchParams.set('state', state);
    redirect(res, back.toString());
  }

  async function token(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const oauthError = (status: number, error: string): void => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error }));
    };
    const form = new URLSearchParams(await readBody(req));
    let clientId = form.get('client_id') ?? '';
    let clientSecret = form.get('client_secret') ?? undefined;
    const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? '');
    if (basic?.[1] !== undefined) {
      const [id, secret] = Buffer.from(basic[1], 'base64').toString('utf8').split(':');
      clientId = decodeURIComponent(id ?? '');
      clientSecret = decodeURIComponent(secret ?? '');
    }
    if (clientId !== options.clientId) return oauthError(401, 'invalid_client');
    if (options.clientSecret !== undefined) {
      if (clientSecret === undefined || !safeEq(clientSecret, options.clientSecret)) {
        return oauthError(401, 'invalid_client');
      }
    }
    if (form.get('grant_type') !== 'authorization_code')
      return oauthError(400, 'unsupported_grant_type');
    const code = form.get('code') ?? '';
    const pending = codes.get(code);
    // A code works once, whether or not the rest of the request is right.
    codes.delete(code);
    if (pending === undefined || pending.expiresAt < Date.now())
      return oauthError(400, 'invalid_grant');
    if (pending.clientId !== clientId || pending.redirectUri !== form.get('redirect_uri')) {
      return oauthError(400, 'invalid_grant');
    }
    const verifier = form.get('code_verifier') ?? '';
    const computed = createHash('sha256').update(verifier, 'ascii').digest('base64url');
    if (verifier === '' || !safeEq(computed, pending.challenge))
      return oauthError(400, 'invalid_grant');

    const claims: Record<string, unknown> = {
      email: pending.user.email,
      token_use: 'id',
      nonce: pending.nonce,
    };
    if (pending.user.emailVerified !== undefined)
      claims.email_verified = pending.user.emailVerified;
    const idToken = await new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer(issuer)
      .setAudience(options.clientId)
      .setSubject(pending.user.sub)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(
      JSON.stringify({
        id_token: idToken,
        access_token: randomBytes(16).toString('base64url'),
        token_type: 'Bearer',
        expires_in: 3600,
      }),
    );
  }

  function endSession(url: URL, res: ServerResponse): void {
    const target =
      url.searchParams.get('post_logout_redirect_uri') ?? url.searchParams.get('logout_uri');
    if (
      url.searchParams.get('client_id') === options.clientId &&
      target !== null &&
      (options.postLogoutRedirectUris ?? []).includes(target)
    ) {
      redirect(res, target);
      return;
    }
    send(res, 200, 'signed out');
  }

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', issuer);
      try {
        if (req.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              issuer,
              authorization_endpoint: `${issuer}/authorize`,
              token_endpoint: `${issuer}/token`,
              jwks_uri: `${issuer}/jwks.json`,
              end_session_endpoint: `${issuer}/logout`,
              response_types_supported: ['code'],
              subject_types_supported: ['public'],
              id_token_signing_alg_values_supported: ['RS256'],
              code_challenge_methods_supported: ['S256'],
              scopes_supported: ['openid', 'email'],
            }),
          );
        } else if (req.method === 'GET' && url.pathname === '/jwks.json') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ keys: [jwk] }));
        } else if (req.method === 'GET' && url.pathname === '/authorize') {
          await authorize(url, res);
        } else if (req.method === 'POST' && url.pathname === '/token') {
          await token(req, res);
        } else if (req.method === 'GET' && url.pathname === '/logout') {
          endSession(url, res);
        } else {
          send(res, 404, 'not found');
        }
      } catch {
        if (!res.headersSent) send(res, 500, 'error');
        else res.end();
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, resolve);
  });
  issuer = `http://${host}:${(server.address() as AddressInfo).port}`;

  return {
    issuer,
    addUser(user) {
      users.set(user.sub, user);
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
