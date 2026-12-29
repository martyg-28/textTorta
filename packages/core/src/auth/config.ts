import { z } from 'zod';
import { TT_ENVS, isLoopbackHost, parseEnv, type Env, type TtEnv } from '../config';
import type { ConfigRule } from '../logger/fields';

/**
 * The issuers a production process accepts: an Amazon Cognito user pool, an Auth0 tenant, or one custom domain
 * named explicitly in AUTH_ISSUER_CUSTOM_DOMAIN. Each is matched against the whole configured string, so
 * userinfo, ports, query strings and look-alike hosts cannot slip through, and the value must be written
 * exactly as the provider writes its `iss` claim.
 *
 * Cognito: `https://cognito-idp.<region>.amazonaws.com/<pool-id>`, where the pool id starts with the region.
 */
const COGNITO_ISSUER_RE =
  /^https:\/\/cognito-idp\.([a-z]{2}(?:-[a-z]+)+-[0-9]+)\.amazonaws\.com\/(\1_[A-Za-z0-9]+)$/;

/** Auth0: `https://<tenant>.auth0.com/` or `https://<tenant>.<region>.auth0.com/`, with the trailing slash. */
const AUTH0_ISSUER_RE =
  /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z]{2})?\.auth0\.com\/$/;

/** Hosts that belong to a known provider: a wrong value there is a matter of form, not of the host. */
const KNOWN_PROVIDER_HOST_RE = /(?:^cognito-idp\.[a-z0-9-]+\.amazonaws\.com|\.auth0\.com)$/;

/** A lower-case DNS name with an alphabetic top-level label: no IP address, port, scheme or path. */
const DNS_NAME_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Region and pool id of a Cognito issuer URL, or null when the URL is not exactly that form. */
export function parseCognitoIssuer(issuer: string): { region: string; userPoolId: string } | null {
  const match = COGNITO_ISSUER_RE.exec(issuer);
  if (match === null) return null;
  return { region: match[1] as string, userPoolId: match[2] as string };
}

export const isCognitoIssuer = (issuer: string): boolean => parseCognitoIssuer(issuer) !== null;

/** True when `domain` may be named as AUTH_ISSUER_CUSTOM_DOMAIN. */
export function isCustomIssuerDomain(domain: string): boolean {
  return domain.length <= 253 && DNS_NAME_RE.test(domain) && !domain.endsWith('.localhost');
}

/** Why a production process refuses `issuer`, as the rule it breaks, or null when it accepts it. */
export function productionIssuerProblem(
  issuer: string,
  customDomain?: string,
): 'not_url' | 'loopback_issuer' | 'https_required' | 'issuer_form' | 'issuer_not_allowed' | null {
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return 'not_url';
  }
  // The test issuer (or anything else on this machine) is never a production identity provider.
  if (isLoopbackHost(url.hostname) || url.hostname.endsWith('.localhost')) return 'loopback_issuer';
  if (url.protocol !== 'https:') return 'https_required';
  if (COGNITO_ISSUER_RE.test(issuer) || AUTH0_ISSUER_RE.test(issuer)) return null;
  if (
    customDomain !== undefined &&
    isCustomIssuerDomain(customDomain) &&
    url.host === customDomain
  ) {
    const canonical = issuer === url.href || `${issuer}/` === url.href;
    const bare = url.username === '' && url.password === '' && !/[?#]/.test(issuer);
    return canonical && bare ? null : 'issuer_form';
  }
  return KNOWN_PROVIDER_HOST_RE.test(url.hostname) ? 'issuer_form' : 'issuer_not_allowed';
}

const ISSUER_MESSAGES = {
  loopback_issuer: 'in production must not be on this machine (no test issuer)',
  https_required:
    'must be https (http only for localhost or a loopback address outside production)',
  issuer_form:
    'must be written exactly as the provider writes it: https://cognito-idp.<region>.amazonaws.com/<user-pool-id> or https://<tenant>.<region>.auth0.com/ (with the trailing slash)',
  issuer_not_allowed:
    'in production must be a Cognito user pool, an Auth0 tenant, or be on the host named in AUTH_ISSUER_CUSTOM_DOMAIN',
  not_url: 'must be a URL',
} as const;

export { isLoopbackHost };

/** True for http on a loopback host (any port): the only plain-http origins ever allowed. */
export function isLoopbackHttp(url: URL): boolean {
  return url.protocol === 'http:' && isLoopbackHost(url.hostname);
}

export const SESSION_SECRET_MIN_BYTES = 32;
/** A secret that is not base64 or hex must be at least this long (43 base64 characters hold 32 bytes)... */
export const SESSION_SECRET_MIN_CHARS = 43;
/** ...and every secret must use at least this many different characters (see HEX_MIN_DISTINCT)... */
export const SESSION_SECRET_MIN_DISTINCT = 16;
/**
 * ...except a pure hex string, whose alphabet has exactly 16 characters: requiring all 16 would refuse about
 * one in four genuine `openssl rand -hex 32` values, so hex needs this many (a random 64-digit hex string
 * has fewer with negligible probability). Its decoded bytes are held to SESSION_SECRET_MIN_DISTINCT_BYTES.
 */
export const SESSION_SECRET_HEX_MIN_DISTINCT = 10;
/** A secret that decodes to at least 32 bytes must have at least this many different byte values. */
export const SESSION_SECRET_MIN_DISTINCT_BYTES = 16;
/** A secret made of one unit of at most this many characters repeated is refused. */
export const SESSION_SECRET_MAX_REPEAT_UNIT = 16;

const HEX_RE = /^(?:[0-9a-fA-F]{2})+$/;
const BASE64_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;

const SECRET_ADVICE = `must decode (hex or base64) to at least ${SESSION_SECRET_MIN_BYTES} bytes, or be at least ${SESSION_SECRET_MIN_CHARS} characters; it must use at least ${SESSION_SECRET_MIN_DISTINCT} different characters and must not be a short repeated pattern; generate one with: openssl rand -base64 48`;

/** True when `value` is some unit of 1 to `maxUnit` characters repeated (a trailing partial copy counts). */
function isRepetition(value: string, maxUnit: number): boolean {
  for (let unit = 1; unit <= maxUnit && unit * 2 <= value.length; unit += 1) {
    let periodic = true;
    for (let i = unit; i < value.length; i += 1) {
      if (value[i] !== value[i - unit]) {
        periodic = false;
        break;
      }
    }
    if (periodic) return true;
  }
  return false;
}

/**
 * Why `value` is not acceptable as a session secret, or null when it is. The same heuristics apply to every
 * value whatever its encoding: at least 16 different characters (10 for pure hex, see
 * SESSION_SECRET_HEX_MIN_DISTINCT) and not a repetition of a unit of up to 16 characters. Then it needs
 * either a hex or base64/base64url decoding of at least 32 bytes with at least 16 different byte values, OR
 * at least 43 characters. The text never contains the value.
 */
export function sessionSecretProblem(value: string): string | null {
  if (new Set(value).size < 2) return `must not be one repeated character; ${SECRET_ADVICE}`;
  const isHex = HEX_RE.test(value);
  const minDistinct = isHex ? SESSION_SECRET_HEX_MIN_DISTINCT : SESSION_SECRET_MIN_DISTINCT;
  if (new Set(value).size < minDistinct) return SECRET_ADVICE;
  if (isRepetition(value, SESSION_SECRET_MAX_REPEAT_UNIT)) {
    return `must not be a short repeated pattern; ${SECRET_ADVICE}`;
  }
  let decoded: Buffer | null = null;
  if (isHex) decoded = Buffer.from(value, 'hex');
  else if (BASE64_RE.test(value)) decoded = Buffer.from(value, 'base64');
  if (decoded !== null && decoded.length >= SESSION_SECRET_MIN_BYTES) {
    return new Set(decoded).size < SESSION_SECRET_MIN_DISTINCT_BYTES
      ? `must decode to at least ${SESSION_SECRET_MIN_DISTINCT_BYTES} different byte values; ${SECRET_ADVICE}`
      : null;
  }
  return value.length >= SESSION_SECRET_MIN_CHARS ? null : SECRET_ADVICE;
}

const sessionSecret = z.string().superRefine((value, ctx) => {
  const problem = sessionSecretProblem(value);
  if (problem !== null) {
    ctx.addIssue({ code: 'custom', message: problem, params: { rule: 'weak_secret' } });
  }
});

/** The fixed path of the OpenID Connect callback route. */
export const CALLBACK_PATH = '/api/auth/callback';

const urlString = z.string().min(1);

/** The two settings that ask for the test-issuer exemption of a production build (see productionRules). */
const exemptionRequested = (env: Env): boolean =>
  env.NODE_ENV === 'production' && env.TT_ENV === 'test' && env.TT_ALLOW_TEST_ISSUER === '1';

/**
 * Whether this process must hold itself to the production rules: https everywhere, no loopback http, an allowed
 * issuer (see productionIssuerProblem). That is the case when `TT_ENV=production`, and also for ANY production build
 * (`NODE_ENV=production`, which `next start` and the standalone server set) except one that has been told
 * twice, explicitly, that it is a test stack: `TT_ENV=test` AND `TT_ALLOW_TEST_ISSUER=1`, and whose issuer is on a
 * loopback host (localhost, 127.0.0.0/8, ::1). A mislabelled or missing `TT_ENV` therefore cannot switch the
 * rules off for a production build, `TT_ENV=production` can never be relaxed, and a non-loopback issuer
 * refuses to start even with both settings.
 */
export function productionRules(env: Env): { strict: boolean; testIssuerAllowed: boolean } {
  const productionBuild = env.NODE_ENV === 'production';
  // The issuer must also be on a loopback host: the exemption exists for a test identity provider on this
  // machine, so a reachable deployment cannot be switched into it with two environment variables (P1-05).
  const testIssuerAllowed =
    exemptionRequested(env) && isLoopbackHost(tryUrl(env.AUTH_ISSUER ?? '')?.hostname ?? '');
  const strict = env.TT_ENV === 'production' || (productionBuild && !testIssuerAllowed);
  return { strict, testIssuerAllowed };
}

/**
 * Authentication variables. No defaults for secrets. `AUTH_CLIENT_SECRET` is optional (a public client
 * uses PKCE alone). Cross-field rules:
 * - `APP_BASE_URL` is an origin (no path, query or fragment), https except http://localhost and
 *   http://127.0.0.1 outside production;
 * - `AUTH_REDIRECT_URI` is `<APP_BASE_URL>/api/auth/callback`;
 * - `AUTH_ISSUER` is https, or http on a loopback host outside production (the test issuer);
 * - under the production rules (see productionRules) the issuer must pass productionIssuerProblem.
 */
export const authConfigSchema = z
  .object({
    TT_ENV: z.enum(TT_ENVS),
    /** Set by Node and Next.js: `production` for a production build. See productionRules. */
    NODE_ENV: z.string().optional(),
    /** `1` lets a production build with TT_ENV=test use a loopback issuer (the e2e stack). See productionRules. */
    TT_ALLOW_TEST_ISSUER: z.string().optional(),
    AUTH_ISSUER: urlString,
    /** One extra production issuer host: an identity provider's custom domain (a bare DNS name). */
    AUTH_ISSUER_CUSTOM_DOMAIN: z.string().optional(),
    AUTH_CLIENT_ID: z.string().min(1),
    AUTH_CLIENT_SECRET: z.string().min(1).optional(),
    AUTH_REDIRECT_URI: urlString,
    /**
     * Where sign-out sends the browser to end the provider's own session (the Cognito hosted-UI /logout
     * endpoint). Optional; an empty value means unset. Without it the discovery document's
     * end_session_endpoint is used when it advertises one, otherwise sign-out is local only.
     */
    AUTH_LOGOUT_URL: z.string().optional(),
    SESSION_SECRET: sessionSecret,
    /**
     * The secret in use before the last rotation. Sessions and sign-in flows sealed with it are still accepted;
     * everything new is sealed with SESSION_SECRET. Remove it once the longest session (8 hours) has passed.
     */
    SESSION_SECRET_PREVIOUS: sessionSecret.optional(),
    APP_BASE_URL: urlString,
  })
  .superRefine((env, ctx) => {
    const production = productionRules(env).strict;
    const fail = (path: string, rule: ConfigRule, message: string): void => {
      ctx.addIssue({ code: 'custom', path: [path], message, params: { rule } });
    };

    if (
      env.SESSION_SECRET_PREVIOUS !== undefined &&
      env.SESSION_SECRET_PREVIOUS === env.SESSION_SECRET
    ) {
      fail('SESSION_SECRET_PREVIOUS', 'must_differ', 'must differ from SESSION_SECRET');
    }

    const base = tryUrl(env.APP_BASE_URL);
    if (base === null) {
      fail('APP_BASE_URL', 'not_url', 'must be a URL');
    } else {
      const httpOk = !production && isLoopbackHttp(base);
      if (base.protocol !== 'https:' && !httpOk) {
        fail(
          'APP_BASE_URL',
          'https_required',
          'must be https (http only for localhost or a loopback address outside production)',
        );
      }
      if (base.pathname !== '/' || base.search !== '' || base.hash !== '' || base.username !== '') {
        fail(
          'APP_BASE_URL',
          'origin_only',
          'must be an origin only: no path, query, fragment or credentials',
        );
      }
      if (env.APP_BASE_URL !== base.origin && env.APP_BASE_URL !== `${base.origin}/`) {
        fail('APP_BASE_URL', 'origin_only', 'must be written as scheme://host[:port]');
      }
      const redirect = tryUrl(env.AUTH_REDIRECT_URI);
      if (redirect === null || redirect.href !== `${base.origin}${CALLBACK_PATH}`) {
        fail(
          'AUTH_REDIRECT_URI',
          'callback_mismatch',
          `must be APP_BASE_URL followed by ${CALLBACK_PATH}`,
        );
      }
    }

    const custom = env.AUTH_ISSUER_CUSTOM_DOMAIN;
    if (custom !== undefined && !isCustomIssuerDomain(custom)) {
      fail(
        'AUTH_ISSUER_CUSTOM_DOMAIN',
        'domain_form',
        'must be a bare lower-case DNS name such as login.example.com',
      );
    }
    const issuer = tryUrl(env.AUTH_ISSUER);
    if (issuer === null) {
      fail('AUTH_ISSUER', 'not_url', ISSUER_MESSAGES.not_url);
    } else if (!production && issuer.protocol !== 'https:' && !isLoopbackHttp(issuer)) {
      fail('AUTH_ISSUER', 'https_required', ISSUER_MESSAGES.https_required);
    }
    if (env.AUTH_LOGOUT_URL !== undefined && env.AUTH_LOGOUT_URL !== '') {
      const logout = tryUrl(env.AUTH_LOGOUT_URL);
      if (logout === null) {
        fail('AUTH_LOGOUT_URL', 'not_url', 'must be a URL');
      } else if (logout.protocol !== 'https:' && !(!production && isLoopbackHttp(logout))) {
        fail(
          'AUTH_LOGOUT_URL',
          'https_required',
          'must be https (http only for localhost or a loopback address outside production)',
        );
      } else if (logout.username !== '' || logout.password !== '' || logout.hash !== '') {
        fail('AUTH_LOGOUT_URL', 'no_credentials', 'must not contain credentials or a fragment');
      }
    }
    if (
      exemptionRequested(env) &&
      !productionRules(env).testIssuerAllowed &&
      productionIssuerProblem(env.AUTH_ISSUER, env.AUTH_ISSUER_CUSTOM_DOMAIN) !== null
    ) {
      fail(
        'TT_ALLOW_TEST_ISSUER',
        'loopback_only',
        'the test issuer exemption needs AUTH_ISSUER on a loopback host (localhost, 127.0.0.0/8 or ::1)',
      );
    }
    if (production && issuer !== null) {
      const problem = productionIssuerProblem(env.AUTH_ISSUER, custom);
      if (problem !== null) fail('AUTH_ISSUER', problem, ISSUER_MESSAGES[problem]);
    }
  });

function tryUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export interface AuthConfig {
  env: TtEnv;
  issuer: string;
  clientId: string;
  clientSecret: string | undefined;
  redirectUri: string;
  /** The configured provider sign-out URL (AUTH_LOGOUT_URL), if any. */
  logoutUrl: string | undefined;
  sessionSecret: string;
  /** The secret before the last rotation: accepted for verification only, never used to seal. */
  previousSessionSecret: string | undefined;
  /** The origin of the application, without a trailing slash. */
  appBaseUrl: string;
  /** Cookies carry `Secure` unless the origin is http://localhost or http://127.0.0.1 outside production. */
  secureCookies: boolean;
  /**
   * True when this production build runs with the test-issuer exemption (TT_ENV=test and TT_ALLOW_TEST_ISSUER=1).
   * The web process logs a warning at every start when it is.
   */
  testIssuerAllowed: boolean;
  /** True when the production rules apply (see productionRules): the discovery document is held to them too. */
  strict: boolean;
}

/** The secrets a sealed cookie may have been sealed with, newest first (see SESSION_SECRET_PREVIOUS). */
export const verificationSecrets = (
  config: Pick<AuthConfig, 'sessionSecret' | 'previousSessionSecret'>,
): string[] =>
  config.previousSessionSecret === undefined
    ? [config.sessionSecret]
    : [config.sessionSecret, config.previousSessionSecret];

/**
 * Validate the authentication variables; throws ConfigError naming every bad variable (never echoing a
 * value). Under the production rules (see productionRules) an issuer that is not allowed makes
 * this throw, which is how the web process refuses to start.
 */
export function loadAuthConfig(env: Env = process.env): AuthConfig {
  const v = parseEnv(authConfigSchema, env);
  const base = new URL(v.APP_BASE_URL);
  const { strict, testIssuerAllowed } = productionRules(v);
  const secureCookies = !(!strict && isLoopbackHttp(base));
  return {
    env: v.TT_ENV,
    issuer: v.AUTH_ISSUER,
    clientId: v.AUTH_CLIENT_ID,
    clientSecret: v.AUTH_CLIENT_SECRET,
    redirectUri: v.AUTH_REDIRECT_URI,
    logoutUrl:
      v.AUTH_LOGOUT_URL === undefined || v.AUTH_LOGOUT_URL === '' ? undefined : v.AUTH_LOGOUT_URL,
    sessionSecret: v.SESSION_SECRET,
    previousSessionSecret: v.SESSION_SECRET_PREVIOUS,
    appBaseUrl: base.origin,
    secureCookies,
    testIssuerAllowed,
    strict,
  };
}
