import { getApp } from '../../../lib/app';
import { unsupportedMethods } from '../../../lib/http';

export const dynamic = 'force-dynamic';

/** How long the probe waits for both databases before answering 503. */
const READY_TIMEOUT_MS = 2_000;

const HEADERS = { 'Cache-Control': 'no-store' } as const;

/**
 * Readiness: can this process serve a real request? Checks the configuration, both database pools
 * (`select 1`) and the role posture of both logins. 200 `{status:"ready"}` or 503 `{status:"unavailable"}`;
 * never a reason, a host name or an error text. `/api/health` stays the liveness probe (no dependencies).
 * No session, no body, no per-request work beyond two trivial queries; the posture check is cached.
 */
export async function GET(): Promise<Response> {
  try {
    const app = await getApp();
    await app.db.ping(READY_TIMEOUT_MS);
    return Response.json({ status: 'ready' }, { headers: HEADERS });
  } catch (error) {
    // The kind of failure only: never its message (it can hold a host name or a role).
    console.error(
      JSON.stringify({
        level: 'error',
        ts: new Date().toISOString(),
        msg: 'readiness check failed',
        error_kind: error instanceof Error ? error.name : 'unknown',
      }),
    );
    return Response.json(
      { status: 'unavailable' },
      { status: 503, headers: { ...HEADERS, 'Retry-After': '1' } },
    );
  }
}

// Every other method: a JSON 405 with Allow, a request id and a log line (see unsupportedMethods).
export const { POST, PUT, PATCH, DELETE, OPTIONS } = unsupportedMethods('/api/ready', ['GET']);
