import { NextResponse, type NextRequest } from 'next/server';
import { securityHeaders } from '@texttorta/core/auth';
import { bodyLimitFor, declaresOversizeBody } from './lib/body-limit';
import { pathProblem } from './lib/path-check';

const isApiPath = (pathname: string): boolean =>
  pathname === '/api' || pathname.startsWith('/api/');

/** The body of every API error: `{ error: { code, message } }` (the same shape as lib/errors.ts). */
const BAD_REQUEST_BODY = { error: { code: 'invalid_input', message: 'The request is invalid.' } };

/**
 * Answer 400 for a path whose encoding is broken, with the security headers, and log one structured line.
 * JSON for /api paths, a plain-text page for the rest. Never logs the path (it may hold an invite token).
 */
function refusePath(
  request: NextRequest,
  problem: string,
  headers: Record<string, string>,
): NextResponse {
  const requestId = crypto.randomUUID();
  const api = isApiPath(request.nextUrl.pathname);
  const response = api
    ? NextResponse.json(BAD_REQUEST_BODY, { status: 400 })
    : new NextResponse('Bad Request\n', {
        status: 400,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
  for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('X-Request-Id', requestId);
  console.warn(
    JSON.stringify({
      level: 'warn',
      ts: new Date().toISOString(),
      request_id: requestId,
      method: request.method,
      route: '(malformed path)',
      status: 400,
      error_code: problem,
      msg: 'request refused',
    }),
  );
  return response;
}

const BODYLESS_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Answer 413 for an API request that declares a body larger than the API reads, before the framework buffers
 * it (and before authentication): once a body exceeds `proxyClientMaxBodySize` the route is handed an empty one,
 * and the refusal would be a misleading 400. Same JSON error as `readJson`, with the security headers.
 */
function refuseBody(request: NextRequest, headers: Record<string, string>): NextResponse {
  const requestId = crypto.randomUUID();
  const response = NextResponse.json(
    { error: { code: 'payload_too_large', message: 'The request is too large.' } },
    { status: 413 },
  );
  for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('X-Request-Id', requestId);
  console.warn(
    JSON.stringify({
      level: 'warn',
      ts: new Date().toISOString(),
      request_id: requestId,
      method: request.method,
      route: '(declared body too large)',
      status: 413,
      error_code: 'payload_too_large',
      msg: 'request refused',
    }),
  );
  return response;
}

/**
 * Security headers on every dynamic response (pages and API), with a fresh CSP nonce per request. Next.js
 * reads the nonce from the request's Content-Security-Policy header and puts it on its own scripts.
 *
 * A path that cannot be decoded is answered here with 400 (see pathProblem): left to Next.js it becomes a bare
 * 500 without these headers. /api responses are never cached.
 */
export function proxy(request: NextRequest): NextResponse {
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const production = process.env.NODE_ENV === 'production' || process.env.TT_ENV === 'production';
  const headers = securityHeaders({ production, nonce });
  const problem = pathProblem(request.nextUrl.pathname);
  if (problem !== null) return refusePath(request, problem, headers);
  if (
    isApiPath(request.nextUrl.pathname) &&
    !BODYLESS_METHODS.has(request.method) &&
    declaresOversizeBody(
      request.headers.get('content-length'),
      bodyLimitFor(request.nextUrl.pathname),
    )
  ) {
    return refuseBody(request, headers);
  }
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', headers['Content-Security-Policy'] as string);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
  if (isApiPath(request.nextUrl.pathname)) response.headers.set('Cache-Control', 'no-store');
  return response;
}

/**
 * Every path except the build's static files and the favicon. The exclusions are exact: a prefix match
 * (`favicon.ico`, with an unescaped `.`, also matched `/favicon.icoXYZ` and `/faviconXico`) left those
 * 404 pages without security headers (SEC-04). `/_next/image` is not excluded: the optimizer is switched off
 * (next.config.ts), so it is a plain 404 that gets the headers like any other.
 */
export const config = {
  // Must stay a literal: Next.js reads it statically.
  matcher: ['/((?!_next/static/|favicon\\.ico$).*)'],
};
