import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { isLoopbackHttp, type AuthConfig } from './config';
import { AuthError } from './errors';
import { createFlow, pkceChallenge, randomToken, safeEqual, type FlowState } from './session';
import { safeReturnPath } from './redirect';

/** The only signature algorithms accepted for an ID token. Never `none`, never an HMAC. */
export const ALLOWED_ID_TOKEN_ALGORITHMS = ['RS256', 'ES256'];

const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const HTTP_TIMEOUT_MS = 5_000;
const MAX_BODY_BYTES = 1_000_000;
const CLOCK_TOLERANCE_SECONDS = 5;

export interface OidcMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  /** Absent when the provider does not advertise one (Amazon Cognito does not in its discovery document). */
  endSessionEndpoint: string | undefined;
}

/** What the identity provider vouches for about the person who signed in. */
export interface VerifiedIdentity {
  /** The configured issuer, which the token's `iss` claim equals. A subject means nothing without it. */
  issuer: string;
  subject: string;
  email: string;
  emailVerified: boolean;
}

/**
 * `email_verified` as providers send it: Cognito sends a boolean in some tokens and the string "true" in
 * others. Only the boolean `true` and the exact string "true" count; everything else, including a missing
 * claim, "True", "1" and 1, is false.
 */
export function parseEmailVerified(value: unknown): boolean {
  return value === true || value === 'true';
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface OidcClientOptions {
  config: Pick<
    AuthConfig,
    | 'issuer'
    | 'clientId'
    | 'clientSecret'
    | 'redirectUri'
    | 'sessionSecret'
    | 'strict'
    | 'logoutUrl'
  >;
  fetch?: FetchLike;
  /** Test seam: where signing keys come from. Defaults to the provider's remote JWKS, cached. */
  keyResolver?: (metadata: OidcMetadata) => JWTVerifyGetKey;
  now?: () => Date;
}

export interface AuthorizationRequest {
  /** Where to send the browser. */
  url: string;
  /** The sealed flow-state cookie value (state, nonce, PKCE verifier, return path). */
  flowCookie: string;
}

function endpointOk(value: unknown, production: boolean, issuer: URL): value is string {
  if (typeof value !== 'string') return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '' || url.hash !== '') return false;
  if (url.protocol === 'https:') return true;
  // Plain http only for the loopback test issuer outside production, and only on the issuer's own origin.
  return !production && isLoopbackHttp(url) && url.origin === issuer.origin;
}

export class OidcClient {
  private readonly config: OidcClientOptions['config'];
  private readonly fetchImpl: FetchLike;
  private readonly resolveKeys: (metadata: OidcMetadata) => JWTVerifyGetKey;
  private readonly now: () => Date;
  private discovered: { metadata: OidcMetadata; at: number } | undefined;
  private discovering: Promise<OidcMetadata> | undefined;
  private keys: { jwksUri: string; getKey: JWTVerifyGetKey } | undefined;

  constructor(options: OidcClientOptions) {
    this.config = options.config;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => new Date());
    this.resolveKeys =
      options.keyResolver ??
      ((metadata) =>
        createRemoteJWKSet(new URL(metadata.jwksUri), {
          timeoutDuration: HTTP_TIMEOUT_MS,
          cooldownDuration: 30_000,
          cacheMaxAge: 10 * 60_000,
        }));
  }

  private async fetchJson(url: string, init: RequestInit): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (cause) {
      throw new AuthError('provider_unavailable', { cause });
    }
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (declared > MAX_BODY_BYTES) throw new AuthError('provider_unavailable');
    let text: string;
    try {
      text = await response.text();
    } catch (cause) {
      throw new AuthError('provider_unavailable', { cause });
    }
    if (text.length > MAX_BODY_BYTES) throw new AuthError('provider_unavailable');
    if (!response.ok) {
      // 4xx from the token endpoint is the provider rejecting the code, not an outage.
      throw new AuthError(response.status >= 500 ? 'provider_unavailable' : 'invalid_callback');
    }
    try {
      return JSON.parse(text) as unknown;
    } catch (cause) {
      throw new AuthError('provider_unavailable', { cause });
    }
  }

  /** The provider's endpoints from `<issuer>/.well-known/openid-configuration`, cached for an hour. */
  async discover(): Promise<OidcMetadata> {
    const cached = this.discovered;
    if (cached !== undefined && this.now().getTime() - cached.at < DISCOVERY_TTL_MS) {
      return cached.metadata;
    }
    this.discovering ??= this.loadDiscovery().finally(() => {
      this.discovering = undefined;
    });
    return this.discovering;
  }

  private async loadDiscovery(): Promise<OidcMetadata> {
    const issuer = new URL(this.config.issuer);
    const url = `${this.config.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
    const doc = await this.fetchJson(url, { headers: { accept: 'application/json' } });
    const production = this.config.strict;
    if (typeof doc !== 'object' || doc === null) throw new AuthError('provider_misconfigured');
    const d = doc as Record<string, unknown>;
    // The issuer in the document must be the configured one, or a mix-up between providers is possible.
    if (d.issuer !== this.config.issuer) throw new AuthError('provider_misconfigured');
    const { authorization_endpoint, token_endpoint, jwks_uri, end_session_endpoint } = d;
    if (
      !endpointOk(authorization_endpoint, production, issuer) ||
      !endpointOk(token_endpoint, production, issuer) ||
      !endpointOk(jwks_uri, production, issuer)
    ) {
      throw new AuthError('provider_misconfigured');
    }
    let endSession: string | undefined;
    if (end_session_endpoint !== undefined) {
      if (!endpointOk(end_session_endpoint, production, issuer)) {
        throw new AuthError('provider_misconfigured');
      }
      endSession = end_session_endpoint;
    }
    const metadata: OidcMetadata = {
      issuer: this.config.issuer,
      authorizationEndpoint: authorization_endpoint,
      tokenEndpoint: token_endpoint,
      jwksUri: jwks_uri,
      endSessionEndpoint: endSession,
    };
    this.discovered = { metadata, at: this.now().getTime() };
    return metadata;
  }

  /**
   * Start an authorization-code flow with PKCE (S256), `state` and `nonce`. `returnTo` is reduced to a
   * same-origin relative path.
   */
  async startAuthorization(returnTo: unknown): Promise<AuthorizationRequest> {
    const metadata = await this.discover();
    const flow: FlowState = {
      state: randomToken(),
      nonce: randomToken(),
      codeVerifier: randomToken(),
      returnTo: safeReturnPath(returnTo),
    };
    const url = new URL(metadata.authorizationEndpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', this.config.clientId);
    url.searchParams.set('redirect_uri', this.config.redirectUri);
    url.searchParams.set('scope', 'openid email');
    url.searchParams.set('state', flow.state);
    url.searchParams.set('nonce', flow.nonce);
    url.searchParams.set('code_challenge', pkceChallenge(flow.codeVerifier));
    url.searchParams.set('code_challenge_method', 'S256');
    return {
      url: url.toString(),
      flowCookie: createFlow(this.config.sessionSecret, flow, this.now()),
    };
  }

  /**
   * Finish the flow: check `state` against the flow cookie, exchange the code (with the PKCE verifier), and
   * verify the ID token, including the nonce.
   */
  async completeAuthorization(
    params: { code: string | null; state: string | null },
    flow: FlowState,
  ): Promise<VerifiedIdentity> {
    if (
      params.code === null ||
      params.code === '' ||
      params.code.length > 2048 ||
      params.state === null ||
      !safeEqual(params.state, flow.state)
    ) {
      throw new AuthError('invalid_callback');
    }
    const metadata = await this.discover();
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: this.config.redirectUri,
      client_id: this.config.clientId,
      code_verifier: flow.codeVerifier,
    });
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    };
    if (this.config.clientSecret !== undefined) {
      const basic = `${encodeURIComponent(this.config.clientId)}:${encodeURIComponent(this.config.clientSecret)}`;
      headers.authorization = `Basic ${Buffer.from(basic, 'utf8').toString('base64')}`;
    }
    const tokens = await this.fetchJson(metadata.tokenEndpoint, {
      method: 'POST',
      headers,
      body: body.toString(),
    });
    const idToken =
      typeof tokens === 'object' && tokens !== null
        ? (tokens as Record<string, unknown>).id_token
        : null;
    if (typeof idToken !== 'string') throw new AuthError('invalid_token');
    return this.verifyIdToken(idToken, flow.nonce);
  }

  /**
   * Verify an ID token: signature against the provider's keys (RS256 or ES256 only), `iss`, `aud` (and `azp`:
   * required when `aud` has several values, and always equal to the client id when present), `exp` (and
   * `nbf`), the nonce, and that it is an ID token. Every failure is the same AuthError('invalid_token').
   */
  async verifyIdToken(idToken: string, expectedNonce: string): Promise<VerifiedIdentity> {
    const metadata = await this.discover();
    if (this.keys?.jwksUri !== metadata.jwksUri) {
      this.keys = { jwksUri: metadata.jwksUri, getKey: this.resolveKeys(metadata) };
    }
    try {
      const { payload } = await jwtVerify(idToken, this.keys.getKey, {
        issuer: this.config.issuer,
        audience: this.config.clientId,
        algorithms: ALLOWED_ID_TOKEN_ALGORITHMS,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        currentDate: this.now(),
        requiredClaims: ['exp', 'iat', 'sub'],
      });
      // OIDC Core 3.1.3.7: with several audiences the token must name the party it was issued to, and when
      // it names one it must be this client (a token issued to another client of the same issuer is not ours).
      const { aud, azp } = payload;
      if (azp !== undefined && azp !== this.config.clientId) throw new AuthError('invalid_token');
      if (Array.isArray(aud) && aud.length > 1 && azp !== this.config.clientId) {
        throw new AuthError('invalid_token');
      }
      if (typeof payload.nonce !== 'string' || !safeEqual(payload.nonce, expectedNonce)) {
        throw new AuthError('invalid_token');
      }
      if (payload.token_use !== undefined && payload.token_use !== 'id') {
        throw new AuthError('invalid_token');
      }
      const issuedAt = payload.iat as number;
      if (issuedAt > this.now().getTime() / 1000 + CLOCK_TOLERANCE_SECONDS) {
        throw new AuthError('invalid_token');
      }
      const { sub, email } = payload;
      if (typeof sub !== 'string' || sub === '' || sub.length > 255) {
        throw new AuthError('invalid_token');
      }
      if (typeof email !== 'string' || email === '') throw new AuthError('invalid_token');
      return {
        issuer: this.config.issuer,
        subject: sub,
        email,
        emailVerified: parseEmailVerified(payload.email_verified),
      };
    } catch (cause) {
      if (cause instanceof AuthError) throw cause;
      throw new AuthError('invalid_token', { cause });
    }
  }

  /**
   * Where to send the browser to end the provider's session. In order: the configured AUTH_LOGOUT_URL (Cognito's
   * /logout or Auth0's /v2/logout) with `client_id` and `logout_uri` (plus `returnTo` for /v2/logout); else the discovery
   * document's end_session_endpoint, with the return address under both the OIDC and the Cognito parameter
   * names; else null (sign-out is local only).
   */
  async endSessionUrl(postLogoutRedirectUri: string): Promise<string | null> {
    if (this.config.logoutUrl !== undefined) {
      const configured = new URL(this.config.logoutUrl);
      configured.searchParams.set('client_id', this.config.clientId);
      configured.searchParams.set('logout_uri', postLogoutRedirectUri);
      // Auth0's /v2/logout names the return address `returnTo`.
      if (configured.pathname === '/v2/logout') {
        configured.searchParams.set('returnTo', postLogoutRedirectUri);
      }
      return configured.toString();
    }
    const { endSessionEndpoint } = await this.discover();
    if (endSessionEndpoint === undefined) return null;
    const url = new URL(endSessionEndpoint);
    url.searchParams.set('client_id', this.config.clientId);
    url.searchParams.set('post_logout_redirect_uri', postLogoutRedirectUri);
    url.searchParams.set('logout_uri', postLogoutRedirectUri);
    return url.toString();
  }
}
