import { loadOwnerConfig } from '../config';
import { createLogger, logFailure } from '../logger';
import { migrate } from './index';

async function main(): Promise<void> {
  const logger = createLogger({ level: 'info' });
  const config = loadOwnerConfig();
  const result = await migrate({
    databaseUrl: config.DATABASE_URL_OWNER,
    ...(process.argv[2] ? { dir: process.argv[2] } : {}),
    ...(process.env.AUTH_ISSUER ? { authIssuer: process.env.AUTH_ISSUER } : {}),
    onApply: (m) => logger.info('migration applied', { version: m.version, migration: m.name }),
  });
  logger.info('migrations complete', { applied_count: result.applied.length });
}

main().catch((error: unknown) => {
  logFailure('migration failed', error);
  process.exit(1);
});
