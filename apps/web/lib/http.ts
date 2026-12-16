import { randomUUID } from 'node:crypto';
import {
  DomainError,
  errorFields,
  logFields,
  isAllowedOrigin,
  isUuid,
  logLine,
  type LogFields,
  type Logger,
} from '@texttorta/core';
import { z } from 'zod';
import { getApp, type App } from './app';
import { authenticate, type SessionUser } from './auth';
import { HttpError, describeError, errorResponse, unauthenticated } from './errors';

const MAX_BODY_BYTES = 16 * 1024;

export interface RouteContext<P> {
  params: Promise<P>;
}

export interface HandlerContext<P> {
  request: Request;
  app: App;
  requestId: string;
  params: P;
  log: Logger;
  /** Record the agency this request is about, so the request log line carries it. */
  bindAgency(agencyId: string): void;
}

export interface AuthedHandlerContext<P> extends HandlerContext<P> {
  user: SessionUser;
}

/** JSON response with optional Set-Cookie headers. */
export function json(
  body: unknown,
  init: { status?: number; cookies?: readonly string[]; headers?: HeadersInit } = {},
): Response {
  const headers = new Headers(init.headers);
  for (const cookie of init.cookies ?? []) headers.append('Set-Cookie', cookie);
  headers.set('Cache-Control', 'no-store');
  return Response.json(body, { status: init.status ?? 200, headers });
}

/** A redirect to a relative location (never built from the Host header), with optional cookies. */
export function redirectTo(
  location: string,
  init: { status?: 302 | 303; cookies?: readonly string[] } = {},
): Response {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' });
  for (const cookie of init.cookies ?? []) headers.append('Set-Cookie', cookie);
  return new Response(null, { status: init.status ?? 303, headers });
}

/** The path `agencyId`, which must be a UUID. */
export function agencyIdParam(value: string): string {
  if (!isUuid(value)) throw new DomainError('invalid_input');
  return value.toLowerCase();
}

/**
 * The body as text, read as a stream and abandoned as soon as it holds more than `limit` bytes: a chunked
 * body without a Content-Length, or one that lies about its length, is cut off after at most one chunk past
 * the limit instead of being buffered whole first (SEC-02).
 */
async function readCapped(request: Request, limit: number, tooLarge: () => Error): Promise<string> {
  if (request.body === null) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks));
}

/** The JSON body, validated: an object matching `schema` (use `.strict()` to refuse unknown keys). */
export async function readJson<S extends z.ZodType>(
  request: Request,
  schema: S,
): Promise<z.output<S>> {
  const type = request.headers.get('content-type') ?? '';
  if (!/^application\/json\s*(;|$)/i.test(type)) {
    throw new HttpError({
      status: 415,
      code: 'unsupported_media_type',
      message: 'The request body must be application/json.',
    });
  }
  const tooLarge = (): HttpError =>
    new HttpError({
      status: 413,
      code: 'payload_too_large',
      message: 'The request is too large.',
    });
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) throw tooLarge();
  const text = await readCapped(request, MAX_BODY_BYTES, tooLarge);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DomainError('invalid_input');
  }
  const result = schema.safeParse(parsed);
  if (!result.success) throw new DomainError('invalid_input');
  return result.data;
}

interface Spec {
  /** The route template, used in logs instead of the real path (which may hold an invite token). */
  route: string;
  /** Skip the same-origin check (only for answers that do nothing, such as a 405). */
  skipOriginCheck?: boolean;
}

async function run<P>(
  spec: Spec & { authenticated: boolean },
  request: Request,
  context: RouteContext<P> | undefined,
  handler: (ctx: AuthedHandlerContext<P>) => Promise<Response>,
): Promise<Response> {
  const requestId = randomUUID();
  const startedAt = performance.now();
  let agencyId: string | undefined;
  let userId: string | undefined;
  let app: App | undefined;
  let response: Response;
  let failure: unknown;
  try {
    app = await getApp();
    const origin = app.auth.appBaseUrl;
    if (
      spec.skipOriginCheck !== true &&
      !isAllowedOrigin(
        {
          method: request.method,
          origin: request.headers.get('origin'),
          referer: request.headers.get('referer'),
        },
        origin,
      )
    ) {
      throw new HttpError({
        status: 403,
        code: 'csrf_rejected',
        message: 'The request did not come from this site.',
      });
    }
    let user: SessionUser | null = null;
    if (spec.authenticated) {
      user = await authenticate(app, request.headers.get('cookie'));
      if (user === null) throw unauthenticated();
      userId = user.userId;
    }
    const params = ((await context?.params) ?? {}) as P;
    response = await handler({
      request,
      app,
      requestId,
      params,
      log: app.logger,
      bindAgency: (id) => {
        agencyId = id;
      },
      user: user as SessionUser,
    });
  } catch (error) {
    failure = error;
    response = errorResponse(describeError(error));
  }
  const status = response.status;
  const headers = new Headers(response.headers);
  headers.set('X-Request-Id', requestId);
  const fields: LogFields = {
    request_id: requestId,
    method: request.method,
    route: spec.route,
    status,
    duration_ms: Math.round(performance.now() - startedAt),
  };
  if (agencyId !== undefined) fields.agency_id = agencyId;
  if (userId !== undefined) fields.user_id = userId;
  // Never the error message (it may hold SQL, an id or an address) and never the URL, cookies or body: only
  // the class of the error and its stable code (a domain code or an SQLSTATE).
  if (failure !== undefined) {
    const { error_name, error_kind, error_code, error_class } = errorFields(failure);
    Object.assign(fields, { error_name, error_kind, error_code, error_class });
  }
  // logFields: the run-time allowlist applies to this object whatever was put in it.
  if (app === undefined) logLine('error', 'request failed', logFields(fields));
  else if (status >= 500) app.logger.error('request failed', logFields(fields));
  else if (status >= 400) app.logger.warn('request refused', logFields(fields));
  else app.logger.info('request', logFields(fields));
  return new Response(response.body, { status, statusText: response.statusText, headers });
}

/** A route that needs no session (sign-in, the callback). */
export function publicRoute<P = Record<string, never>>(
  spec: Spec,
  handler: (ctx: HandlerContext<P>) => Promise<Response>,
): (request: Request, context?: RouteContext<P>) => Promise<Response> {
  return (request, context) =>
    run({ ...spec, authenticated: false }, request, context, (c) => handler(c));
}

/**
 * A route that needs a signed-in user. 401 for a missing, altered, expired or foreign session cookie (all
 * alike), 403 for a state-changing request from another origin. The handler decides the agency and calls
 * services that re-read membership and role from the database on every call.
 */
export function authedRoute<P = Record<string, never>>(
  spec: Spec,
  handler: (ctx: AuthedHandlerContext<P>) => Promise<Response>,
): (request: Request, context?: RouteContext<P>) => Promise<Response> {
  return (request, context) => run({ ...spec, authenticated: true }, request, context, handler);
}

/** The HTTP methods a route file may export a handler for. */
export const ROUTE_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type RouteMethod = (typeof ROUTE_METHODS)[number];

type RouteFn = (request: Request, context?: RouteContext<never>) => Promise<Response>;

/**
 * Handlers for every method the route does NOT support, so a wrong method gets the same kind of answer as every
 * other API error: JSON `{ error: { code: 'method_not_allowed', ... } }` with 405, an `Allow` header naming the
 * real methods, an `X-Request-Id` and a log line, instead of the framework's bare 405 (P1-11). `OPTIONS` answers
 * 204 with the same `Allow`; `HEAD` is answered for a GET route by Next.js and is only refused here when the
 * route has no GET. Use it like `export const { POST, PUT, PATCH, DELETE, OPTIONS } = unsupportedMethods(...)`
 * with the names of the methods the file does not define itself.
 */
export function unsupportedMethods(
  route: string,
  supported: readonly RouteMethod[],
): Record<RouteMethod | 'HEAD' | 'OPTIONS', RouteFn> {
  const allowed = new Set<string>(supported);
  if (allowed.has('GET')) allowed.add('HEAD');
  allowed.add('OPTIONS');
  const allow = [...allowed].sort().join(', ');
  const refuse = publicRoute({ route, skipOriginCheck: true }, async () => {
    throw new HttpError({
      status: 405,
      code: 'method_not_allowed',
      message: 'This method is not supported here.',
      allow,
    });
  }) as RouteFn;
  // Marks the handler as a refusal, so a test (or a reader of the module) can tell real methods from these.
  Object.assign(refuse, { isMethodNotAllowed: true });
  const options: RouteFn = () =>
    Promise.resolve(
      new Response(null, { status: 204, headers: { Allow: allow, 'Cache-Control': 'no-store' } }),
    );
  Object.assign(options, { isMethodNotAllowed: true });
  return {
    GET: refuse,
    POST: refuse,
    PUT: refuse,
    PATCH: refuse,
    DELETE: refuse,
    HEAD: refuse,
    OPTIONS: options,
  };
}
