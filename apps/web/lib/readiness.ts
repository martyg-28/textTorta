import type { App } from './app';

/** How long a caller waits for the probe before it is told "unavailable". */
export const READY_TIMEOUT_MS = 2_000;
/** How long a finished probe's answer is reused (one probe per second per process, however many callers). */
export const READY_CACHE_MS = 1_000;
/** The largest difference between the database clock and this server's clock that still counts as ready. */
export const MAX_CLOCK_SKEW_MS = 30_000;

interface Probe {
  app: App;
  /** The probe in flight, or the finished one while its answer is still fresh. */
  flight: Promise<boolean> | undefined;
  /** When the answer was recorded (undefined while the probe is running). */
  at: number | undefined;
}

let probe: Probe | undefined;

/** Forget the cached answer (tests only). */
export function resetReadiness(): void {
  probe = undefined;
}

const logLine = (level: 'error' | 'warn', msg: string, extra: Record<string, unknown> = {}): void =>
  (level === 'error' ? console.error : console.warn)(
    JSON.stringify({ level, ts: new Date().toISOString(), msg, ...extra }),
  );

/** One real check: both pools, the role posture, and the database clock against this server's. */
async function runProbe(app: App, now: () => number): Promise<boolean> {
  try {
    await app.db.ping(READY_TIMEOUT_MS);
    const before = now();
    const databaseMs = await app.db.system.databaseTimeMs();
    const skewMs = databaseMs - (before + now()) / 2;
    if (Math.abs(skewMs) > MAX_CLOCK_SKEW_MS) {
      // Sessions are issued on the database clock and checked against this one: a large gap is an operator
      // problem to fix (NTP), and it must be visible, not a silent sign-in problem.
      logLine('warn', 'readiness: the database clock and this server clock disagree', {
        clock_skew_seconds: Math.round(skewMs / 100) / 10,
        max_skew_seconds: MAX_CLOCK_SKEW_MS / 1000,
      });
      return false;
    }
    return true;
  } catch (error) {
    // The kind of failure only: never its message (it can hold a host name or a role).
    logLine('error', 'readiness check failed', {
      error_kind: error instanceof Error ? error.name : 'unknown',
    });
    return false;
  }
}

/**
 * Whether `app` can serve a real request. Single flight: every caller that arrives while a probe is running
 * shares it, and its answer is reused for `READY_CACHE_MS`, so a flood of readiness requests costs the database
 * about one probe per second. A caller waits at most `READY_TIMEOUT_MS`; a probe that is still running after
 * that is not abandoned or repeated (the next callers share it), so a stalled database never collects queued
 * probes.
 */
export async function checkReady(
  app: App,
  now: () => number = Date.now,
  timeoutMs: number = READY_TIMEOUT_MS,
): Promise<boolean> {
  if (probe === undefined || probe.app !== app) {
    probe = { app, flight: undefined, at: undefined };
  }
  const current = probe;
  if (current.flight !== undefined) {
    const fresh = current.at === undefined || now() - current.at < READY_CACHE_MS;
    if (fresh) return waitFor(current.flight, timeoutMs);
  }
  const flight = runProbe(app, now).then((ok) => {
    current.at = now();
    return ok;
  });
  current.flight = flight;
  current.at = undefined;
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
