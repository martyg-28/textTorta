import { closeApp } from './app';

/**
 * Graceful shutdown. The Next.js server already handles SIGTERM and SIGINT: it stops accepting connections,
 * waits for the open ones to finish and exits with 128 + the signal number. This adds one listener beside it
 * that ends the database pools. `pg` lets queries that already hold a connection finish before it closes the
 * pool, so requests that are in flight are not cut off, and the database sees an orderly disconnect instead
 * of a dropped socket. The listener never exits the process itself (Next owns the exit code).
 */
export function installShutdownHooks(
  proc: Pick<NodeJS.Process, 'once'> = process,
  close: () => Promise<void> = closeApp,
): void {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    proc.once(signal, () => {
      close().catch((error: unknown) => {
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
