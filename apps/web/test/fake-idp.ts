import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { FetchLike, OidcClientOptions } from '@texttorta/core';

export interface FakeIdentity {
  sub: string;
  email: string;
  emailVerified: boolean;
}

export interface FakeIdp {
  issuer: string;
  clientId: string;
  /** Pass to OidcClient: serves discovery and the token endpoint. */
  fetch: FetchLike;
  /** Pass to OidcClient: the provider's signing key. */
  keyResolver: NonNullable<OidcClientOptions['keyResolver']>;
  /** An authorization code that the token endpoint will redeem for an ID token about `identity`. */
  mint(identity: FakeIdentity, nonce: string): string;
  /** Number of requests the provider has served (to prove a code path made none). */
  requests: string[];
}

/**
 * An in-process identity provider for the web integration tests: OIDC discovery, a token endpoint and a real
 * RS256 signing key, with no sockets. It lives under apps/web/test (never shipped) and only the tests use it.
 */
export async function createFakeIdp(
  options: { issuer?: string; clientId?: string; endSessionEndpoint?: string } = {},
): Promise<FakeIdp> {
  const issuer = options.issuer ?? 'https://idp.example.test/pool';
  const clientId = options.clientId ?? 'test-client';
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] };
  const codes = new Map<string, { identity: FakeIdentity; nonce: string }>();
  const requests: string[] = [];
  let counter = 0;

  const handle: FetchLike = async (url, init) => {
    requests.push(url);
    if (url === `${issuer}/.well-known/openid-configuration`) {
      return Response.json({
        issuer,
        authorization_endpoint: 'https://idp.example.test/oauth2/authorize',
        token_endpoint: 'https://idp.example.test/oauth2/token',
        jwks_uri: 'https://idp.example.test/jwks.json',
        ...(options.endSessionEndpoint === undefined
          ? {}
          : { end_session_endpoint: options.endSessionEndpoint }),
      });
    }
    if (url === 'https://idp.example.test/oauth2/token') {
      const body = new URLSearchParams(String(init?.body ?? ''));
      const entry = codes.get(body.get('code') ?? '');
      if (entry === undefined) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      const idToken = await new SignJWT({
        sub: entry.identity.sub,
        email: entry.identity.email,
        email_verified: entry.identity.emailVerified,
        nonce: entry.nonce,
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(issuer)
        .setAudience(clientId)
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(privateKey);
      return Response.json({ id_token: idToken });
    }
    return new Response('not found', { status: 404 });
  };

  return {
    issuer,
    clientId,
    fetch: handle,
    keyResolver: () => createLocalJWKSet(jwks),
    mint(identity, nonce) {
      const code = `code-${counter++}`;
      codes.set(code, { identity, nonce });
      return code;
    },
    requests,
  };
}
