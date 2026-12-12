import { createLogger, loadRuntimeConfig, logError, type Logger } from '@texttorta/core';

const SHUTDOWN_TIMEOUT_MS = 10_000;

type Closer = () => Promise<void> | void;

/**
 * Explicit shutdown: run every closer (queue consumers and pools register here in later milestones),
 * bounded by a timeout, then exit. Exit code 0 on a clean stop, 1 if a closer failed or timed out.
 */
function createShutdown(logger: Logger, closers: Closer[], timeoutMs: number) {
  let started = false;
  return async (signal: 'SIGTERM' | 'SIGINT'): Promise<void> => {
    if (started) return;
    started = true;
    logger.info('worker stopping', { signal });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
    });
    try {
      const outcome = await Promise.race([
        Promise.all(closers.map((close) => close())).then(() => 'closed' as const),
        timeout,
      ]);
      if (outcome === 'timeout') {
        logger.error('worker shutdown timed out', { timeout_ms: timeoutMs });
        process.exit(1);
      }
      logger.info('worker stopped');
      process.exit(0);
    } catch (error) {
      logError(logger, 'worker shutdown failed', error);
      process.exit(1);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}

function main(): void {
  const config = loadRuntimeConfig();
  const logger = createLogger({ level: config.LOG_LEVEL });

  // Keeps the process alive until a signal arrives. Queue consumers arrive in later milestones.
  const keepAlive = setInterval(() => undefined, 60_000);
  const shutdown = createShutdown(logger, [() => clearInterval(keepAlive)], SHUTDOWN_TIMEOUT_MS);
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
  // Logged last: a supervisor (or a test) that signals on seeing this line must find the handlers installed.
  logger.info('worker started', { tt_env: config.TT_ENV });
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
