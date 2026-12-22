import {
  createDatabase,
  logError,
  relayOutbox,
  type Database,
  type Logger,
  type MessagingProvider,
  type RuntimeConfig,
} from '@texttorta/core';

export const RELAY_INTERVAL_MS = 1_000;
const BATCH = 10;

export interface Relay {
  /** Finishes the pass in progress, then closes the database pools. */
  stop(): Promise<void>;
}

/**
 * Drain the outbox until stopped. The database is connected on the first pass and reconnected after a
 * failure, so a database that is down delays sending but does not stop the worker.
 */
export function startRelay(
  config: RuntimeConfig,
  provider: MessagingProvider,
  liveSendingEnabled: boolean,
  logger: Logger,
  intervalMs: number = RELAY_INTERVAL_MS,
): Relay {
  let db: Database | undefined;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();

  const pass = async (): Promise<void> => {
    let more = false;
    try {
      db ??= await createDatabase(config, { max: 2, maxSystem: 4 });
      const result = await relayOutbox(db, provider, { liveSendingEnabled, batch: BATCH });
      if (result.claimed > 0) {
        logger.info('outbox relayed', {
          claimed_count: result.claimed,
          sent_count: result.sent,
          failed_count: result.failed,
        });
      }
      more = result.claimed === BATCH;
    } catch (error) {
      logError(logger, 'outbox relay failed', error);
    }
    if (!stopped) schedule(more ? 0 : intervalMs);
  };
  const schedule = (delay: number): void => {
    timer = setTimeout(() => {
      running = pass();
    }, delay);
  };
  schedule(intervalMs);

  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
      await db?.close();
    },
  };
}
