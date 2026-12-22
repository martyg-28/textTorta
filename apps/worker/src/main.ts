import { createLogger, loadMessaging, loadRuntimeConfig, type Logger } from '@texttorta/core';
import { startRelay } from './relay';

const SHUTDOWN_TIMEOUT_MS = 10_000;

type Closer = () => Promise<void> | void;

/**
 * Explicit shutdown: run every closer (queue consumers and pools register here in later milestones),
 * bounded by a timeout, then exit. Exit code 0 on a clean stop, 1 if a closer failed or timed out.
 */
function createShutdown(logger: Logger, closers: Closer[], timeoutMs: number) {
  let started = false;
  return async (signal: string): Promise<void> => {
    if (started) return;
    started = true;
    logger.info({ signal }, 'worker stopping');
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
        logger.error({ timeout_ms: timeoutMs }, 'worker shutdown timed out');
        process.exit(1);
      }
      logger.info('worker stopped');
      process.exit(0);
    } catch (error) {
      logger.error({ err: error }, 'worker shutdown failed');
      process.exit(1);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}

function main(): void {
  const config = loadRuntimeConfig();
  const logger = createLogger({ level: config.LOG_LEVEL });

  const messaging = loadMessaging();
  // The web process reads the same variable when it decides whether to queue or hold a message.
  logger.warn(
    { live_sending_enabled: messaging.liveSendingEnabled },
    'LIVE_SENDING_ENABLED must have the same value for web and worker',
  );

  // Keeps the process alive until a signal arrives.
  const keepAlive = setInterval(() => undefined, 60_000);
  const closers: Closer[] = [() => clearInterval(keepAlive)];
  // Without a provider nothing is ever queued, so there is nothing to relay.
  if (messaging.provider !== null) {
    const relay = startRelay(config, messaging.provider, messaging.liveSendingEnabled, logger);
    closers.push(() => relay.stop());
  }
  const shutdown = createShutdown(logger, closers, SHUTDOWN_TIMEOUT_MS);
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
  // Logged last: a supervisor (or a test) that signals on seeing this line must find the handlers installed.
  logger.info({ tt_env: config.TT_ENV }, 'worker started');
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
