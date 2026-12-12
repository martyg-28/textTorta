import { createLogger, loadRuntimeConfig } from '@texttorta/core';

function main(): void {
  const config = loadRuntimeConfig();
  const logger = createLogger({ level: config.LOG_LEVEL });
  logger.info({ tt_env: config.TT_ENV }, 'worker started');

  // Keeps the event loop alive until SIGTERM/SIGINT. Queue consumers arrive in later milestones.
  const keepAlive = setInterval(() => undefined, 60_000);

  const shutdown = (signal: string): void => {
    logger.info({ signal }, 'worker stopping');
    clearInterval(keepAlive);
    process.exitCode = 0;
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
