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
import { getApp, trackRequest, type App } from './app';
import { authenticate, type SessionUser } from './auth';
import { bodyLimitFor, declaresOversizeBody, isSwallowedChunkedBody } from './body-limit';
import { HttpError, describeError, errorResponse, unauthenticated } from './errors';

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
 * The raw body bytes, read as a stream and abandoned as soon as it holds more than `limit` bytes: a chunked
 * body without a Content-Length, or one that lies about its length, is cut off after at most one chunk past
 * the limit instead of being buffered whole first (SEC-02).
 */
export async function readCapped(
  request: Request,
  limit: number,
  tooLarge: () => Error,
): Promise<Buffer> {
  if (request.body === null) return Buffer.alloc(0);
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
  return Buffer.concat(chunks);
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
  const limit = bodyLimitFor(new URL(request.url).pathname);
  if (declaresOversizeBody(request.headers.get('content-length'), limit)) throw tooLarge();
  const text = new TextDecoder('utf-8').decode(await readCapped(request, limit, tooLarge));
  if (isSwallowedChunkedBody(request.headers.get('transfer-encoding'), text)) throw tooLarge();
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
  // Counted from the first line, so a shutdown drain waits for this request before it closes the pools.
  const finished = trackRequest();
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
  } finally {
    finished();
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

export { ROUTE_METHODS, unsupportedMethods, type RouteMethod } from './methods';
