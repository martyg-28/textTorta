import { randomUUID } from 'node:crypto';
import { getApp, isDraining } from '../../../lib/app';
import { unsupportedMethods } from '../../../lib/http';
import { checkReadyWithin } from '../../../lib/readiness';

export const dynamic = 'force-dynamic';

const HEADERS = { 'Cache-Control': 'no-store' } as const;

const unavailable = (requestId: string): Response =>
  Response.json(
    { status: 'unavailable' },
    { status: 503, headers: { ...HEADERS, 'Retry-After': '1', 'X-Request-Id': requestId } },
  );

/**
 * With READY_LOCAL_ONLY=true, for a host that has no private listener or firewall rule of its own (Render): the
 * probe answers only a request addressed to this machine, such as a `fetch` of
 * `http://127.0.0.1:$PORT/api/ready` run with `node -e` in the service's shell (the image has no curl; the full
 * command is in docs/DEPLOYMENT.md). A public request reaches the service under its public host name, so it gets
 * a 404.
 */
function refusedAsPublic(request: Request | undefined): boolean {
  if (process.env.READY_LOCAL_ONLY !== 'true') return false;
  const host = request?.headers.get('host') ?? '';
  return !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
}

/**
 * Readiness: can this process serve a real request? Checks the configuration, both database pools
 * (`select 1`), the role posture of both logins and that the database clock and this server's clock agree
 * (see lib/readiness.ts). 200 `{status:"ready"}` or 503 `{status:"unavailable"}`; never a reason, a host name or
 * an error text. 503 as soon as a shutdown signal has been handled, so the load balancer stops sending traffic
 * while requests that are already running finish. `/api/health` stays the liveness probe (the orchestrator's restart decision; no dependencies).
 * No session and no body. The probe is single-flight and its answer is cached for a second, so any number of
 * requests cost the database about one probe a second.
 *
 * This endpoint is for the load balancer's health check (traffic routing) and the deployment gate. It is unauthenticated and does real work, so it should
 * not be routed on the public listener: expose it only to the load balancer or the private network.
 */
export async function GET(request?: Request): Promise<Response> {
  const requestId = randomUUID();
  if (refusedAsPublic(request)) {
    return Response.json(
      { error: { code: 'not_found', message: 'Not found.' } },
      { status: 404, headers: { ...HEADERS, 'X-Request-Id': requestId } },
    );
  }
  if (isDraining()) return unavailable(requestId);
  // Building the application on first use is inside the probe's time budget: a database that never answers
  // must not hold the probe for the pools' connection timeout.
  const ready = await checkReadyWithin(getApp, { requestId });
  return ready
    ? Response.json({ status: 'ready' }, { headers: { ...HEADERS, 'X-Request-Id': requestId } })
    : unavailable(requestId);
}

// Every other method: a JSON 405 with Allow, a request id and a log line (see unsupportedMethods).
export const { POST, PUT, PATCH, DELETE, OPTIONS } = unsupportedMethods('/api/ready', ['GET']);
