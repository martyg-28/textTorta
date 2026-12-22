/**
 * Preloaded with `node --import` in the container images. ECS injects the database endpoint as plain variables
 * and each login's user and password from Secrets Manager; the application wants connection URLs. Build them
 * here, always with sslmode=verify-full against the RDS certificate authorities, so no URL with a password is
 * ever stored in a template, a task definition or a secret.
 */
/* global process */
export const DEFAULT_CA_PATH = '/app/rds-ca.pem';

const LOGINS = [
  ['DB_APP', 'DATABASE_URL'],
  ['DB_SYSTEM', 'DATABASE_URL_SYSTEM'],
  ['DB_OWNER', 'DATABASE_URL_OWNER'],
];

/** Set the DATABASE_URL* variables in `env` from the DB_* parts and remove the passwords from it. */
export function composeDatabaseUrls(env) {
  if (!env.DB_HOST) return env;
  const { DB_HOST: host, DB_PORT: port = '5432', DB_NAME: name } = env;
  if (!name) throw new Error('DB_NAME is required when DB_HOST is set');
  const ca = env.DB_CA_PATH || DEFAULT_CA_PATH;
  for (const [prefix, target] of LOGINS) {
    const user = env[`${prefix}_USER`];
    const password = env[`${prefix}_PASSWORD`];
    if (!user && !password) continue;
    if (!user || !password) throw new Error(`${prefix}_USER and ${prefix}_PASSWORD go together`);
    env[target] =
      `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/` +
      `${encodeURIComponent(name)}?sslmode=verify-full&sslrootcert=${ca}`;
    Reflect.deleteProperty(env, `${prefix}_PASSWORD`);
  }
  return env;
}

composeDatabaseUrls(process.env);
