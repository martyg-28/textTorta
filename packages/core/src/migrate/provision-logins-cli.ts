import { ConfigError } from '../config';
import { createLogger } from '../logger';
import { ProvisionError, provisionLoginsFromEnv } from './provision-logins';

async function main(): Promise<void> {
  const logger = createLogger({ level: 'info' });
  const names = await provisionLoginsFromEnv();
  logger.info('login roles provisioned', { login_count: names.length });
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError || error instanceof ProvisionError) {
    process.stderr.write(`${error.message}\n`);
  } else {
    // Never print the stack of a connection error blindly: it may echo connection details.
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  }
  process.exit(1);
});
