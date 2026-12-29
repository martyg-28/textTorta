import {
  createLogger,
  credentialsOf,
  loadOwnerConfig,
  loadProvisionConfig,
  migrate,
  provisionLogins,
} from '@texttorta/core';
import { scramSha256Verifier } from './scram';

/**
 * The production migration step: apply db/migrations as the owner, then create or update the two runtime logins.
 * Unlike `npm run db:provision-logins` (development and CI), only SCRAM verifiers are sent to the server, unless
 * DB_PASSWORD_ENCODING=plain: Neon refuses a pre-hashed password, so there the password travels (inside TLS) in
 * the CREATE ROLE / ALTER ROLE statement and Neon hashes it. In that mode ALTER ROLE is sent only when the login
 * cannot already connect with the password (it is new, or the password was rotated).
 */
export async function runMigrationTask(
  env: Readonly<Record<string, string | undefined>> = process.env,
  dir?: string,
): Promise<void> {
  const logger = createLogger({ level: 'info' });
  const encoding = env.DB_PASSWORD_ENCODING || 'scram';
  if (encoding !== 'scram' && encoding !== 'plain') {
    throw new Error('DB_PASSWORD_ENCODING must be scram or plain');
  }
  const owner = loadOwnerConfig(env);
  const config = loadProvisionConfig({ ...env, DATABASE_URL_ADMIN: owner.DATABASE_URL_OWNER });
  const result = await migrate({
    databaseUrl: owner.DATABASE_URL_OWNER,
    ...(dir === undefined ? {} : { dir }),
    ...(env.AUTH_ISSUER ? { authIssuer: env.AUTH_ISSUER } : {}),
    onApply: (m) => logger.info('migration applied', { version: m.version, migration: m.name }),
  });
  logger.info('migrations complete', { applied_count: result.applied.length });
  const login = (url: string, group: 'tt_app' | 'tt_system') => {
    const { user, password } = credentialsOf(url);
    return encoding === 'plain'
      ? { name: user, password, group, connectUrl: url }
      : { name: user, password: scramSha256Verifier(password), group };
  };
  const specs = [
    login(config.DATABASE_URL, 'tt_app'),
    login(config.DATABASE_URL_SYSTEM, 'tt_system'),
  ];
  await provisionLogins(config.DATABASE_URL_ADMIN, specs);
  logger.info('login roles provisioned', { login_count: specs.length });
}
