import { ConfigError, loadOwnerConfig } from '../config';
import { createLogger } from '../logger';
import { MigrationError, migrate } from './index';

async function main(): Promise<void> {
  const logger = createLogger({ level: 'info' });
  const config = loadOwnerConfig();
  const result = await migrate({
    databaseUrl: config.DATABASE_URL_OWNER,
    ...(process.argv[2] ? { dir: process.argv[2] } : {}),
    onApply: (m) => logger.info('migration applied', { version: m.version, migration: m.name }),
  });
  logger.info('migrations complete', { applied_count: result.applied.length });
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError || error instanceof MigrationError) {
    process.stderr.write(`${error.message}\n`);
  } else {
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
  }
  process.exit(1);
});
