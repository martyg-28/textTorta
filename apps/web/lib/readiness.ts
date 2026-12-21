import type { App } from './app';

/** How long a caller waits for the probe before it is told "unavailable". */
export const READY_TIMEOUT_MS = 2_000;
/** How long a finished probe's answer is reused (one probe per second per process, however many callers). */
export const READY_CACHE_MS = 1_000;
/** A difference between the database clock and this server's clock above this is logged (once a minute). */
export const WARN_CLOCK_SKEW_MS = 30_000;
/**
 * The largest difference that still counts as ready. Sessions tolerate an issue time 10 minutes ahead of this
 * server's clock (SESSION_ISSUE_SKEW_SECONDS); past 9 minutes sign-ins would start to be refused, so only then is
 * the process taken out of rotation. Below it a skew is a warning, not an outage.
 */
export const MAX_CLOCK_SKEW_MS = 9 * 60_000;
/** The skew warning is written at most this often per process. */
export const SKEW_WARN_INTERVAL_MS = 60_000;

interface Probe {
  app: App;
  /** The probe in flight, or the finished one while its answer is still fresh. */
  flight: Promise<boolean> | undefined;
  /** When the answer was recorded (undefined while the probe is running). */
  at: number | undefined;
  /** When the probe started: a flight older than twice the timeout is abandoned. */
  startedAt: number;
}

let probe: Probe | undefined;
let lastSkewWarning: number | undefined;

/** Forget the cached answer and the skew-warning rate limit (tests only). */
export function resetReadiness(): void {
  probe = undefined;
  lastSkewWarning = undefined;
}

export const logLine = (
  level: 'error' | 'warn',
  msg: string,
  extra: Record<string, unknown> = {},
): void =>
  (level === 'error' ? console.error : console.warn)(
    JSON.stringify({ level, ts: new Date().toISOString(), msg, ...extra }),
  );

/** One real check: both pools, the role posture, and the database clock against this server's. */
async function runProbe(
  app: App,
  now: () => number,
  timeoutMs: number,
  requestId?: string,
): Promise<boolean> {
  const ids = requestId === undefined ? {} : { request_id: requestId };
  try {
    await app.db.ping(timeoutMs);
    const before = now();
    const databaseMs = await app.db.system.databaseTimeMs(timeoutMs);
    const skewMs = databaseMs - (before + now()) / 2;
    if (Math.abs(skewMs) > WARN_CLOCK_SKEW_MS) {
      // Sessions are issued on the database clock and checked against this one: a gap is an operator problem to
      // fix (NTP) and must be visible, not a silent sign-in problem. Logged at most once a minute.
      const at = now();
      if (lastSkewWarning === undefined || at - lastSkewWarning >= SKEW_WARN_INTERVAL_MS) {
        lastSkewWarning = at;
        logLine('warn', 'readiness: the database clock and this server clock disagree', {
          ...ids,
          clock_skew_seconds: Math.round(skewMs / 100) / 10,
          warn_skew_seconds: WARN_CLOCK_SKEW_MS / 1000,
          max_skew_seconds: MAX_CLOCK_SKEW_MS / 1000,
        });
      }
      if (Math.abs(skewMs) > MAX_CLOCK_SKEW_MS) return false;
    }
    return true;
  } catch (error) {
    // The kind of failure only: never its message (it can hold a host name or a role).
    logLine('error', 'readiness check failed', {
      ...ids,
      error_kind: error instanceof Error ? error.name : 'unknown',
    });
    return false;
  }
}

/**
 * Whether `app` can serve a real request. Single flight: every caller that arrives while a probe is running
 * shares it, and its answer is reused for `READY_CACHE_MS`, so a flood of readiness requests costs the database
 * about one probe per second. A caller waits at most `READY_TIMEOUT_MS`; a probe that is still running after
 * that is not repeated (the next callers share it), so a stalled database never collects queued probes. The probe's
 * queries have their own client-side timeout (the same budget), and a flight older than twice the timeout is
 * abandoned so the next caller probes again on another connection.
 */
export async function checkReady(
  app: App,
  now: () => number = Date.now,
  timeoutMs: number = READY_TIMEOUT_MS,
  requestId?: string,
): Promise<boolean> {
  if (probe === undefined || probe.app !== app) {
    probe = { app, flight: undefined, at: undefined, startedAt: now() };
  }
  const current = probe;
  if (current.flight !== undefined) {
    const fresh = current.at === undefined || now() - current.at < READY_CACHE_MS;
    // A flight still running after twice the timeout is stuck (a black-holed connection that the probe's own
    // query timeouts have not yet ended): abandon it, so this caller starts a fresh probe on another connection.
    const stuck = current.at === undefined && now() - current.startedAt > 2 * timeoutMs;
    if (fresh && !stuck) return waitFor(current.flight, timeoutMs);
  }
  const flight = runProbe(app, now, timeoutMs, requestId).then((ok) => {
    // An abandoned flight finishing late must not overwrite the answer of the one that replaced it.
    if (current.flight === flight) current.at = now();
    return ok;
  });
  current.flight = flight;
  current.at = undefined;
  current.startedAt = now();
  return waitFor(flight, timeoutMs);
}

async function waitFor(flight: Promise<boolean>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([flight, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * checkReady for a caller that does not have the application yet: building it (first use, or the next attempt
 * after a failed one) is part of the same `timeoutMs` budget, so a database that never answers cannot hold the
 * probe for the connection timeout of the pools. When the budget runs out first the answer is "not ready"; the
 * attempt keeps running and is shared by the next callers (and forgotten by getApp if it fails).
 */
export async function checkReadyWithin(
  getApp: () => Promise<App>,
  options: {
    requestId?: string;
    now?: () => number;
    timeoutMs?: number;
  } = {},
): Promise<boolean> {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? READY_TIMEOUT_MS;
  const ids = options.requestId === undefined ? {} : { request_id: options.requestId };
  const started = now();
  let timer: NodeJS.Timeout | undefined;
  const expired = Symbol('expired');
  const timeout = new Promise<typeof expired>((resolve) => {
    timer = setTimeout(() => resolve(expired), timeoutMs);
  });
  let app: App | typeof expired;
  try {
    app = await Promise.race([getApp(), timeout]);
  } catch (error) {
    logLine('error', 'readiness check failed', {
      ...ids,
      error_kind: error instanceof Error ? error.name : 'unknown',
    });
    return false;
  } finally {
    clearTimeout(timer);
  }
  if (app === expired) {
    logLine('error', 'readiness check failed', { ...ids, error_kind: 'StartupTimeout' });
    return false;
  }
  return checkReady(app, now, Math.max(1, timeoutMs - (now() - started)), options.requestId);
}
