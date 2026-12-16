import { randomUUID } from 'node:crypto';
import type { DestinationStream } from 'pino';
import { createLogger, type Logger } from '@texttorta/core/logger';

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'];

let refusalLogger: Logger | undefined;
let refusalDestination: DestinationStream | undefined;

/**
 * The logger of the 405 refusals: the same JSON-lines logger as the rest of the application (same line shape,
 * redaction and `LOG_LEVEL`), built from the logger module alone. Importing `@texttorta/core/logger` pulls in
 * neither the application nor the database layer, so a wrong method is still answered, and logged, while the
 * database is down. Created on first use, so `LOG_LEVEL` is read when the first refusal happens.
 */
function logger(): Logger {
  const level = process.env.LOG_LEVEL;
  refusalLogger ??= createLogger({
    level: level !== undefined && LOG_LEVELS.includes(level) ? level : 'info',
    ...(refusalDestination === undefined ? {} : { destination: refusalDestination }),
  });
  return refusalLogger;
}

/** Tests: write the refusal lines to `destination` (and read `LOG_LEVEL` again); undefined restores stdout. */
export function useRefusalLogDestination(destination: DestinationStream | undefined): void {
  refusalDestination = destination;
  refusalLogger = undefined;
}

/** The HTTP methods a route file may export a handler for. */
export const ROUTE_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type RouteMethod = (typeof ROUTE_METHODS)[number];

type RouteFn = (request: Request, context?: { params: Promise<never> }) => Promise<Response>;

/**
 * Handlers for every method the route does NOT support, so a wrong method gets the same kind of answer as every
 * other API error: JSON `{ error: { code: 'method_not_allowed', ... } }` with 405, an `Allow` header naming the
 * real methods, an `X-Request-Id` and a log line, instead of the framework's bare 405 (P1-11). `OPTIONS` answers
 * 204 with the same `Allow`; `HEAD` is answered for a GET route by Next.js and is only refused here when the
 * route has no GET. Use it like `export const { POST, PUT, PATCH, DELETE, OPTIONS } = unsupportedMethods(...)`
 * with the names of the methods the file does not define itself.
 *
 * Deliberately self-contained: a refusal needs nothing from the application, so it must not build the app, touch
 * the database or import the database layer (a wrong method is still a 405 while the database is down, and the
 * liveness route stays free of dependencies). The log line is written by the
 * standalone logger above, as one JSON object on stdout like every other line.
 */
export function unsupportedMethods(
  route: string,
  supported: readonly RouteMethod[],
): Record<RouteMethod | 'HEAD' | 'OPTIONS', RouteFn> {
  const allowed = new Set<string>(supported);
  if (allowed.has('GET')) allowed.add('HEAD');
  allowed.add('OPTIONS');
  const allow = [...allowed].sort().join(', ');
  const refuse: RouteFn = (request) => {
    const requestId = randomUUID();
    logger().warn(
      {
        request_id: requestId,
        method: request.method,
        route,
        status: 405,
        error_kind: 'HttpError',
        error_code: 'method_not_allowed',
      },
      'request refused',
    );
    return Promise.resolve(
      Response.json(
        { error: { code: 'method_not_allowed', message: 'This method is not supported here.' } },
        {
          status: 405,
          headers: { Allow: allow, 'Cache-Control': 'no-store', 'X-Request-Id': requestId },
        },
      ),
    );
  };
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
