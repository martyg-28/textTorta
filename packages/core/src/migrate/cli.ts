import { ConfigError, loadOwnerConfig } from '../config';
import { createLogger } from '../logger';
import { MigrationError, migrate } from './index';

async function main(): Promise<void> {
  const logger = createLogger({ level: 'info' });
  const config = loadOwnerConfig();
  const result = await migrate({
    databaseUrl: config.DATABASE_URL_OWNER,
    ...(process.argv[2] ? { dir: process.argv[2] } : {}),
    onApply: (m) => logger.info({ version: m.version, name: m.name }, 'migration applied'),
  });
  logger.info({ applied: result.applied.length }, 'migrations complete');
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
