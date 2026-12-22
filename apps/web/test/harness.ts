import { randomBytes } from 'node:crypto';
import {
  OidcClient,
  cookieNames,
  createDatabase,
  createLogger,
  createSession,
  loadAuthConfig,
  loadMessaging,
  loadRuntimeConfig,
  type Database,
  type PoolOptions,
} from '@texttorta/core';
import { createTenancyTestDatabase, type TenancyTestDatabase } from '@texttorta/core/testing';
import { closeApp, installApp, type App } from '../lib/app';
import { GET as callbackGet } from '../app/api/auth/callback/route';
import { GET as loginGet } from '../app/api/auth/login/route';
import { createFakeIdp, type FakeIdentity, type FakeIdp } from './fake-idp';

export const BASE_URL = 'http://127.0.0.1:3100';
export const ISSUER = 'http://127.0.0.1:4999';

export const SECURE_BASE_URL = 'https://app.example.test';

/** `name=value` of a Set-Cookie header. */
export const cookiePair = (setCookie: string): string => setCookie.split(';')[0] as string;

export interface SignInResult {
  login: CallResult;
  callback: CallResult;
  /** The cookies the browser would hold after the callback, as a Cookie header value. */
  cookie: string;
}

export interface ApiHarness {
  app: App;
  /** The application origin the routes are called with (http://127.0.0.1:3100, or https when `secure`). */
  baseUrl: string;
  names: ReturnType<typeof cookieNames>;
  idp: FakeIdp | undefined;
  /**
   * The whole sign-in through the real login and callback routes against the in-process provider (needs
   * `idp`). `cookies` are extra cookies the browser sends on both requests.
   */
  signIn(identity: FakeIdentity, options?: { cookies?: string }): Promise<SignInResult>;
  db: Database;
  t: TenancyTestDatabase;
  logs: Record<string, unknown>[];
  sessionSecret: string;
  /** Cookie header value for a valid session of `userId`. */
  cookieFor(userId: string, now?: Date): string;
  close(): Promise<void>;
}

/**
 * A real PostgreSQL database (migrated, with the tt_app and tt_system test logins), the real services, and a
 * logger that keeps its lines. The route handlers are then called with real Request objects.
 */
export async function startHarness(
  options: {
    previousSecret?: string;
    /** https://app.example.test, so the cookies are Secure and `__Host-` prefixed. */
    secure?: boolean;
    /** Use an in-process identity provider (needed for `signIn`). */
    idp?: FakeIdp | true;
    /** Options for the database pools (timeouts, size). */
    pool?: PoolOptions;
    /** Extra environment variables for the configuration. */
    env?: Record<string, string>;
    /** Called with the throwaway database as soon as it exists (the harness's own failure-path test uses it). */
    onDatabase?: (t: TenancyTestDatabase) => void;
  } = {},
): Promise<ApiHarness> {
  const idp = options.idp === true ? await createFakeIdp() : options.idp;
  const t = await createTenancyTestDatabase();
  options.onDatabase?.(t);
  const opened: { db?: Database } = {};
  try {
    return await assemble(t, idp, options, opened);
  } catch (error) {
    // A failed start must not leak its throwaway database, nor leave pools open on it.
    await closeApp().catch(() => undefined);
    await opened.db?.close().catch(() => undefined);
    await t.drop().catch(() => undefined);
    throw error;
  }
}

type HarnessOptions = NonNullable<Parameters<typeof startHarness>[0]>;

async function assemble(
  t: TenancyTestDatabase,
  idp: FakeIdp | undefined,
  options: HarnessOptions,
  opened: { db?: Database },
): Promise<ApiHarness> {
  const baseUrl = options.secure === true ? SECURE_BASE_URL : BASE_URL;
  const sessionSecret = randomBytes(32).toString('base64url');
  const env = {
    TT_ENV: 'test',
    LOG_LEVEL: 'info',
    DATABASE_URL: t.appUrl,
    DATABASE_URL_SYSTEM: t.systemUrl,
    AUTH_ISSUER: idp?.issuer ?? ISSUER,
    AUTH_CLIENT_ID: idp?.clientId ?? 'test-client',
    AUTH_REDIRECT_URI: `${baseUrl}/api/auth/callback`,
    SESSION_SECRET: sessionSecret,
    APP_BASE_URL: baseUrl,
    ...options.env,
    ...(options.previousSecret === undefined
      ? {}
      : { SESSION_SECRET_PREVIOUS: options.previousSecret }),
  };
  const runtime = loadRuntimeConfig(env);
  const auth = loadAuthConfig(env);
  const db = await createDatabase(runtime, { max: 8, ...options.pool });
  opened.db = db;
  const logs: Record<string, unknown>[] = [];
  const logger = createLogger({
    level: 'info',
    destination: {
      write(line: string) {
        logs.push(JSON.parse(line) as Record<string, unknown>);
      },
    },
  });
  const oidc = new OidcClient({
    config: auth,
    ...(idp === undefined ? {} : { fetch: idp.fetch, keyResolver: idp.keyResolver }),
  });
  const app: App = { runtime, auth, db, logger, oidc, messaging: loadMessaging(env) };
  installApp(app);
  const names = cookieNames(auth.secureCookies);
  return {
    app,
    baseUrl,
    names,
    idp,
    async signIn(identity, signInOptions = {}) {
      if (idp === undefined) throw new Error('startHarness({ idp }) is required for signIn');
      const extra = signInOptions.cookies;
      const login = await call(loginGet, '/api/auth/login?returnTo=%2Fteam', {
        base: baseUrl,
        ...(extra === undefined ? {} : { cookie: extra }),
      });
      const flowSet = login.setCookies.find((c) => c.startsWith(`${names.flow}=`));
      const location = login.headers.get('location');
      if (flowSet === undefined || location === null) return { login, callback: login, cookie: '' };
      const authorize = new URL(location);
      const code = idp.mint(identity, authorize.searchParams.get('nonce') ?? '');
      const state = authorize.searchParams.get('state') ?? '';
      const cookie = [extra, cookiePair(flowSet)].filter((c) => c !== undefined).join('; ');
      const callback = await call(
        callbackGet,
        `/api/auth/callback?code=${code}&state=${encodeURIComponent(state)}`,
        { base: baseUrl, cookie },
      );
      const held = callback.setCookies
        .filter((c) => !/Max-Age=0/.test(c))
        .map(cookiePair)
        .join('; ');
      return { login, callback, cookie: held };
    },
    db,
    t,
    logs,
    sessionSecret,
    cookieFor: (userId, now) => `${names.session}=${createSession(sessionSecret, userId, now)}`,
    async close() {
      await closeApp();
      await t.drop();
    },
  };
}

export interface CallOptions {
  /** The application origin to call (default http://127.0.0.1:3100). */
  base?: string;
  method?: string;
  cookie?: string | undefined;
  /** Sent as the Origin header. Defaults to the application origin for unsafe methods. */
  origin?: string | null;
  referer?: string;
  body?: unknown;
  rawBody?: string;
  contentType?: string | null;
  params?: Record<string, string>;
  headers?: Record<string, string>;
}

export interface CallResult {
  status: number;
  headers: Headers;
  text: string;
  json: unknown;
  setCookies: string[];
}

type RouteFn = (request: Request, context?: { params: Promise<never> }) => Promise<Response>;

/** Call a route handler with a real Request, exactly as Next.js would. */
export async function call(
  handler: unknown,
  path: string,
  options: CallOptions = {},
): Promise<CallResult> {
  const method = options.method ?? 'GET';
  const headers = new Headers(options.headers);
  const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  const base = options.base ?? BASE_URL;
  const origin = options.origin === undefined ? (unsafe ? base : null) : options.origin;
  if (origin !== null) headers.set('Origin', origin);
  if (options.referer !== undefined) headers.set('Referer', options.referer);
  if (options.cookie !== undefined) headers.set('Cookie', options.cookie);
  let body: string | undefined;
  if (options.rawBody !== undefined) body = options.rawBody;
  else if (options.body !== undefined) body = JSON.stringify(options.body);
  if (body !== undefined && options.contentType !== null) {
    headers.set('Content-Type', options.contentType ?? 'application/json');
  }
  const request = new Request(`${base}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
  });
  const route = handler as RouteFn;
  const response = await route(request, {
    params: Promise.resolve(options.params ?? {}) as Promise<never>,
  });
  const text = await response.text();
  let json: unknown;
  try {
    json = text === '' ? undefined : JSON.parse(text);
  } catch {
    json = undefined;
  }
  return {
    status: response.status,
    headers: response.headers,
    text,
    json,
    setCookies: response.headers.getSetCookie(),
  };
}

/** The `error` object of a JSON error response. */
export const errorOf = (r: CallResult): { code: string; message: string } =>
  (r.json as { error: { code: string; message: string } }).error;
