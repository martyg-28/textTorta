import { createLogger, logFailure } from '../logger';
import { provisionLoginsFromEnv } from './provision-logins';

async function main(): Promise<void> {
  const logger = createLogger({ level: 'info' });
  const names = await provisionLoginsFromEnv();
  logger.info('login roles provisioned', { login_count: names.length });
}

main().catch((error: unknown) => {
  logFailure('login provisioning failed', error);
  process.exit(1);
});
