import pg from 'pg';
import { loadProvisionConfig, type Env } from '../config';

/** Login roles may not reuse these names: they are group roles, the owner, or the superuser. */
const RESERVED_LOGIN_NAMES = ['tt_app', 'tt_system', 'tt_owner', 'postgres', 'public'];

/** Advisory lock key serialising provisioning runs on one cluster (taken on the admin database). */
const PROVISION_LOCK_KEY = 7_409_113_003;

export interface LoginSpec {
  /** Login role name. Quoted as an identifier; never interpolated. */
  name: string;
  /** Password. Comes from an environment variable, never from source. Never logged. */
  password: string;
  /** Group role the login joins (and only that one). */
  group: 'tt_app' | 'tt_system';
}

export class ProvisionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProvisionError';
  }
}

/** User name and password from a postgres:// URL (decoded). */
export function credentialsOf(url: string): { user: string; password: string } {
  const parsed = new URL(url);
  return {
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
  };
}

function validate(spec: LoginSpec): void {
  if (spec.name === '' || spec.password === '') {
    throw new ProvisionError(`Login for ${spec.group} needs a user name and a password in its URL`);
  }
  if (RESERVED_LOGIN_NAMES.includes(spec.name.toLowerCase()) || /^pg_/i.test(spec.name)) {
    throw new ProvisionError(`Login role name for ${spec.group} is reserved: ${spec.name}`);
  }
}

/**
 * Create or update LOGIN roles that are members of tt_app / tt_system, with the given passwords.
 * Idempotent and safe to run concurrently (serialised by an advisory lock; a lost create race falls
 * through to the update path). Requires the group roles to exist (run `npm run db:migrate` first) and
 * a connection with CREATEROLE. The passwords are only ever sent as bound parameters to `format()`.
 */
export async function provisionLogins(
  adminUrl: string,
  specs: readonly LoginSpec[],
): Promise<void> {
  for (const spec of specs) validate(spec);
  const names = specs.map((s) => s.name);
  if (new Set(names).size !== names.length) {
    throw new ProvisionError('The app and system logins must be different roles');
  }
  const client = new pg.Client({ connectionString: adminUrl });
  client.on('error', () => undefined);
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [PROVISION_LOCK_KEY]);
    try {
      for (const group of ['tt_app', 'tt_system']) {
        const { rowCount } = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [
          group,
        ]);
        if (!rowCount) {
          throw new ProvisionError(
            `Group role ${group} does not exist; run npm run db:migrate first`,
          );
        }
      }
      for (const spec of specs) await provisionOne(client, spec);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [PROVISION_LOCK_KEY]).catch(() => {
        // The connection closes next, which releases the lock anyway.
      });
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}

// CREATE may state every restriction. ALTER by a non-superuser must not even mention SUPERUSER,
// BYPASSRLS or REPLICATION (PostgreSQL treats mentioning them as an attempt to change them), so for an
// existing role those three are verified instead of set.
const CREATE_ATTRS = 'LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT';
const ALTER_ATTRS = 'LOGIN NOCREATEDB NOCREATEROLE INHERIT';

async function provisionOne(client: pg.Client, spec: LoginSpec): Promise<void> {
  const other = spec.group === 'tt_app' ? 'tt_system' : 'tt_app';
  const existing = await client.query<{
    rolsuper: boolean;
    rolbypassrls: boolean;
    rolreplication: boolean;
  }>('SELECT rolsuper, rolbypassrls, rolreplication FROM pg_roles WHERE rolname = $1', [spec.name]);
  const current = existing.rows[0];
  if (current && (current.rolsuper || current.rolbypassrls || current.rolreplication)) {
    throw new ProvisionError(
      `Refusing to reuse existing superuser/BYPASSRLS/REPLICATION role ${spec.name}`,
    );
  }
  const create = async (): Promise<void> => {
    const sql = await client.query<{ sql: string }>(
      `SELECT format('CREATE ROLE %I ${CREATE_ATTRS} PASSWORD %L', $1::text, $2::text) AS sql`,
      [spec.name, spec.password],
    );
    await client.query(sql.rows[0]?.sql ?? '');
  };
  const alter = async (): Promise<void> => {
    const sql = await client.query<{ sql: string }>(
      `SELECT format('ALTER ROLE %I WITH ${ALTER_ATTRS} PASSWORD %L', $1::text, $2::text) AS sql`,
      [spec.name, spec.password],
    );
    await client.query(sql.rows[0]?.sql ?? '');
  };
  if (current) {
    await alter();
  } else {
    try {
      await create();
    } catch (error) {
      const code = error instanceof pg.DatabaseError ? error.code : undefined;
      if (code !== '42710' && code !== '23505') throw error;
      await alter();
    }
  }
  const grants = await client.query<{ grant_sql: string; revoke_sql: string }>(
    `SELECT format('GRANT %I TO %I', $1::text, $2::text) AS grant_sql,
            format('REVOKE %I FROM %I', $3::text, $2::text) AS revoke_sql`,
    [spec.group, spec.name, other],
  );
  const row = grants.rows[0];
  await client.query(row?.revoke_sql ?? '');
  await client.query(row?.grant_sql ?? '');
}

/** Provision the app and system logins named in DATABASE_URL and DATABASE_URL_SYSTEM. */
export async function provisionLoginsFromEnv(env: Env = process.env): Promise<string[]> {
  const config = loadProvisionConfig(env);
  const app = credentialsOf(config.DATABASE_URL);
  const system = credentialsOf(config.DATABASE_URL_SYSTEM);
  await provisionLogins(config.DATABASE_URL_ADMIN, [
    { name: app.user, password: app.password, group: 'tt_app' },
    { name: system.user, password: system.password, group: 'tt_system' },
  ]);
  return [app.user, system.user];
}
