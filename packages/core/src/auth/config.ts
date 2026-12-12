import { z } from 'zod';
import { TT_ENVS, parseEnv, type Env, type TtEnv } from '../config';

/**
 * The only issuer a production process accepts: an Amazon Cognito user pool,
 * `https://cognito-idp.<region>.amazonaws.com/<pool-id>`, where the pool id starts with the same region.
 * The whole string is matched, so userinfo, ports, paths, query strings and look-alike hosts cannot slip
 * through.
 */
const COGNITO_ISSUER_RE =
  /^https:\/\/cognito-idp\.([a-z]{2}(?:-[a-z]+)+-[0-9]+)\.amazonaws\.com\/(\1_[A-Za-z0-9]+)$/;

const COGNITO_POOL_ID_RE = /^([a-z]{2}(?:-[a-z]+)+-[0-9]+)_[A-Za-z0-9]+$/;

/** Region and pool id of a Cognito issuer URL, or null when the URL is not exactly that form. */
export function parseCognitoIssuer(issuer: string): { region: string; userPoolId: string } | null {
  const match = COGNITO_ISSUER_RE.exec(issuer);
  if (match === null) return null;
  return { region: match[1] as string, userPoolId: match[2] as string };
}

export const isCognitoIssuer = (issuer: string): boolean => parseCognitoIssuer(issuer) !== null;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1']);

/** True for http://localhost and http://127.0.0.1 (any port): the only plain-http origins ever allowed. */
export function isLoopbackHttp(url: URL): boolean {
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
}

export const SESSION_SECRET_MIN_BYTES = 32;

/** The fixed path of the OpenID Connect callback route. */
export const CALLBACK_PATH = '/api/auth/callback';

const urlString = z.string().min(1);

/**
 * Authentication variables. No defaults for secrets. `AUTH_CLIENT_SECRET` is optional (a public client
 * uses PKCE alone). Cross-field rules:
 * - `APP_BASE_URL` is an origin (no path, query or fragment), https except http://localhost and
 *   http://127.0.0.1 outside production;
 * - `AUTH_REDIRECT_URI` is `<APP_BASE_URL>/api/auth/callback`;
 * - `AUTH_ISSUER` is https, or http on a loopback host outside production (the test issuer);
 * - when `TT_ENV=production` the issuer must be a Cognito user pool issuer, and `COGNITO_USER_POOL_ID`, when
 *   set, must be that pool.
 */
export const authConfigSchema = z
  .object({
    TT_ENV: z.enum(TT_ENVS),
    AUTH_ISSUER: urlString,
    AUTH_CLIENT_ID: z.string().min(1),
    AUTH_CLIENT_SECRET: z.string().min(1).optional(),
    AUTH_REDIRECT_URI: urlString,
    SESSION_SECRET: z
      .string()
      .refine((v) => Buffer.byteLength(v, 'utf8') >= SESSION_SECRET_MIN_BYTES, {
        message: `must be at least ${SESSION_SECRET_MIN_BYTES} bytes`,
      }),
    APP_BASE_URL: urlString,
    /** When set, invited users are created in this Cognito pool; when absent the `none` adapter is used. */
    COGNITO_USER_POOL_ID: z.string().min(1).optional(),
    /** Region for the Cognito API; defaults to the region in COGNITO_USER_POOL_ID. */
    AWS_REGION: z.string().min(1).optional(),
  })
  .superRefine((env, ctx) => {
    const production = env.TT_ENV === 'production';
    const fail = (path: string, message: string): void => {
      ctx.addIssue({ code: 'custom', path: [path], message });
    };

    const base = tryUrl(env.APP_BASE_URL);
    if (base === null) {
      fail('APP_BASE_URL', 'must be a URL');
    } else {
      const httpOk = !production && isLoopbackHttp(base);
      if (base.protocol !== 'https:' && !httpOk) {
        fail(
          'APP_BASE_URL',
          'must be https (http only for localhost or 127.0.0.1 outside production)',
        );
      }
      if (base.pathname !== '/' || base.search !== '' || base.hash !== '' || base.username !== '') {
        fail('APP_BASE_URL', 'must be an origin only: no path, query, fragment or credentials');
      }
      if (env.APP_BASE_URL !== base.origin && env.APP_BASE_URL !== `${base.origin}/`) {
        fail('APP_BASE_URL', 'must be written as scheme://host[:port]');
      }
      const redirect = tryUrl(env.AUTH_REDIRECT_URI);
      if (redirect === null || redirect.href !== `${base.origin}${CALLBACK_PATH}`) {
        fail('AUTH_REDIRECT_URI', `must be APP_BASE_URL followed by ${CALLBACK_PATH}`);
      }
    }

    const issuer = tryUrl(env.AUTH_ISSUER);
    if (issuer === null) {
      fail('AUTH_ISSUER', 'must be a URL');
    } else if (issuer.protocol !== 'https:' && !(!production && isLoopbackHttp(issuer))) {
      fail(
        'AUTH_ISSUER',
        'must be https (http only for localhost or 127.0.0.1 outside production)',
      );
    }
    if (production) {
      const cognito = parseCognitoIssuer(env.AUTH_ISSUER);
      if (cognito === null) {
        fail(
          'AUTH_ISSUER',
          'in production must be https://cognito-idp.<region>.amazonaws.com/<user-pool-id>',
        );
      } else if (
        env.COGNITO_USER_POOL_ID !== undefined &&
        env.COGNITO_USER_POOL_ID !== cognito.userPoolId
      ) {
        fail('COGNITO_USER_POOL_ID', 'must be the user pool named by AUTH_ISSUER');
      }
    }
    if (
      env.COGNITO_USER_POOL_ID !== undefined &&
      !COGNITO_POOL_ID_RE.test(env.COGNITO_USER_POOL_ID)
    ) {
      fail('COGNITO_USER_POOL_ID', 'must look like <region>_<id>');
    }
  });

function tryUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export type IdentityProviderConfig =
  { kind: 'none' } | { kind: 'cognito'; userPoolId: string; region: string };

export interface AuthConfig {
  env: TtEnv;
  issuer: string;
  clientId: string;
  clientSecret: string | undefined;
  redirectUri: string;
  sessionSecret: string;
  /** The origin of the application, without a trailing slash. */
  appBaseUrl: string;
  /** Cookies carry `Secure` unless the origin is http://localhost or http://127.0.0.1 outside production. */
  secureCookies: boolean;
  identityProvider: IdentityProviderConfig;
}

/**
 * Validate the authentication variables; throws ConfigError naming every bad variable (never echoing a
 * value). With `TT_ENV=production` and an issuer that is not a Cognito user pool this throws, which is how
 * the web process refuses to start.
 */
export function loadAuthConfig(env: Env = process.env): AuthConfig {
  const v = parseEnv(authConfigSchema, env);
  const base = new URL(v.APP_BASE_URL);
  const secureCookies = !(v.TT_ENV !== 'production' && isLoopbackHttp(base));
  let identityProvider: IdentityProviderConfig = { kind: 'none' };
  if (v.COGNITO_USER_POOL_ID !== undefined) {
    const region = v.AWS_REGION ?? (COGNITO_POOL_ID_RE.exec(v.COGNITO_USER_POOL_ID)?.[1] as string);
    identityProvider = { kind: 'cognito', userPoolId: v.COGNITO_USER_POOL_ID, region };
  }
  return {
    env: v.TT_ENV,
    issuer: v.AUTH_ISSUER,
    clientId: v.AUTH_CLIENT_ID,
    clientSecret: v.AUTH_CLIENT_SECRET,
    redirectUri: v.AUTH_REDIRECT_URI,
    sessionSecret: v.SESSION_SECRET,
    appBaseUrl: base.origin,
    secureCookies,
    identityProvider,
  };
}
