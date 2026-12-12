import { randomBytes } from 'node:crypto';
import {
  OidcClient,
  SESSION_COOKIE,
  createDatabase,
  createLogger,
  createSession,
  loadAuthConfig,
  loadRuntimeConfig,
  type Database,
  type IdentityProvider,
} from '@texttorta/core';
import { createTenancyTestDatabase, type TenancyTestDatabase } from '@texttorta/core/testing';
import { closeApp, installApp, type App } from '../lib/app';

export const BASE_URL = 'http://127.0.0.1:3100';
export const ISSUER = 'http://127.0.0.1:4999';

export interface RecordingIdentityProvider extends IdentityProvider {
  calls: string[];
  failWith: Error | undefined;
}

export interface ApiHarness {
  app: App;
  db: Database;
  t: TenancyTestDatabase;
  logs: Record<string, unknown>[];
  identity: RecordingIdentityProvider;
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
  options: { identityKind?: 'none' | 'cognito'; previousSecret?: string } = {},
): Promise<ApiHarness> {
  const t = await createTenancyTestDatabase();
  const sessionSecret = randomBytes(32).toString('base64url');
  const env = {
    TT_ENV: 'test',
    LOG_LEVEL: 'info',
    DATABASE_URL: t.appUrl,
    DATABASE_URL_SYSTEM: t.systemUrl,
    AUTH_ISSUER: ISSUER,
    AUTH_CLIENT_ID: 'test-client',
    AUTH_REDIRECT_URI: `${BASE_URL}/api/auth/callback`,
    SESSION_SECRET: sessionSecret,
    APP_BASE_URL: BASE_URL,
    ...(options.previousSecret === undefined
      ? {}
      : { SESSION_SECRET_PREVIOUS: options.previousSecret }),
    ...(options.identityKind === 'cognito'
      ? { COGNITO_USER_POOL_ID: 'us-east-1_TestPool', AWS_REGION: 'us-east-1' }
      : {}),
  };
  const runtime = loadRuntimeConfig(env);
  const auth = loadAuthConfig(env);
  const db = await createDatabase(runtime, { max: 8 });
  const logs: Record<string, unknown>[] = [];
  const logger = createLogger({
    level: 'info',
    destination: {
      write(line: string) {
        logs.push(JSON.parse(line) as Record<string, unknown>);
      },
    },
  });
  const identity: RecordingIdentityProvider = {
    calls: [],
    failWith: undefined,
    createInvitedUser(input) {
      this.calls.push(input.email);
      return this.failWith === undefined ? Promise.resolve() : Promise.reject(this.failWith);
    },
  };
  const app: App = { runtime, auth, db, logger, oidc: new OidcClient({ config: auth }), identity };
  installApp(app);
  return {
    app,
    db,
    t,
    logs,
    identity,
    sessionSecret,
    cookieFor: (userId, now) => `${SESSION_COOKIE}=${createSession(sessionSecret, userId, now)}`,
    async close() {
      await closeApp();
      await t.drop();
    },
  };
}

export interface CallOptions {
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
  const origin = options.origin === undefined ? (unsafe ? BASE_URL : null) : options.origin;
  if (origin !== null) headers.set('Origin', origin);
  if (options.referer !== undefined) headers.set('Referer', options.referer);
  if (options.cookie !== undefined) headers.set('Cookie', options.cookie);
  let body: string | undefined;
  if (options.rawBody !== undefined) body = options.rawBody;
  else if (options.body !== undefined) body = JSON.stringify(options.body);
  if (body !== undefined && options.contentType !== null) {
    headers.set('Content-Type', options.contentType ?? 'application/json');
  }
  const request = new Request(`${BASE_URL}${path}`, {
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
