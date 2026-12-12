import pg from 'pg';
import { loadAdminConfig, loadOwnerConfig, type Env } from '../config';

export interface EnsureDatabaseResult {
  name: string;
  created: boolean;
}

/** Database name from a connection URL. */
export function databaseNameOf(url: string): string {
  return decodeURIComponent(new URL(url).pathname.slice(1));
}

/**
 * Create the database named in `ownerUrl` (DATABASE_URL_OWNER) if it does not exist, connecting with
 * `adminUrl` (DATABASE_URL_ADMIN). Idempotent: an existing database is left alone.
 */
export async function createDatabaseIfMissing(
  adminUrl: string,
  ownerUrl: string,
): Promise<EnsureDatabaseResult> {
  const name = databaseNameOf(ownerUrl);
  const client = new pg.Client({ connectionString: adminUrl });
  client.on('error', () => undefined);
  await client.connect();
  try {
    const { rowCount } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (rowCount) return { name, created: false };
    await client.query(`CREATE DATABASE "${name.replaceAll('"', '""')}"`);
    return { name, created: true };
  } finally {
    await client.end();
  }
}

export async function createDatabaseFromEnv(env: Env = process.env): Promise<EnsureDatabaseResult> {
  const { DATABASE_URL_ADMIN } = loadAdminConfig(env);
  const { DATABASE_URL_OWNER } = loadOwnerConfig(env);
  return createDatabaseIfMissing(DATABASE_URL_ADMIN, DATABASE_URL_OWNER);
}
