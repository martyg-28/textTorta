import { beginShutdown } from './app';

/**
 * Graceful shutdown. The Next.js server already handles SIGTERM and SIGINT: it stops accepting connections,
 * keeps serving the requests it already holds and exits with 128 + the signal number once they are done. This
 * adds one listener beside it that starts a drain (see `beginShutdown`): /api/ready answers 503 at once, no new
 * database pools are built, and the pools are closed when the last in-flight request has finished, or after a
 * 10 second grace period if one never does. Closing the pools at the signal itself would break requests that
 * are still running (a request that needs two queries would fail on the second with "Cannot use a pool after
 * calling end"). The listener never exits the process itself (Next owns the exit code).
 */
export function installShutdownHooks(
  proc: Pick<NodeJS.Process, 'once'> = process,
  begin: () => Promise<void> = beginShutdown,
): void {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    proc.once(signal, () => {
      begin().catch((error: unknown) => {
        console.error(
          JSON.stringify({
            level: 'error',
            msg: 'shutdown: closing the database pools failed',
            error_kind: error instanceof Error ? error.name : 'unknown',
          }),
        );
      });
    });
  }
}
