import pg from 'pg';
import { loadProvisionConfig, type Env } from '../config';
import type { FailureReason } from '../logger/fields';

/** Login roles may not reuse these names: they are group roles, the owner, or the superuser. */
const RESERVED_LOGIN_NAMES = ['tt_app', 'tt_system', 'tt_owner', 'postgres', 'public'];

/** Advisory lock key serialising provisioning runs on one cluster (taken on the admin database). */
const PROVISION_LOCK_KEY = 7_409_113_003;

export interface LoginSpec {
  /** Login role name. Quoted as an identifier; never interpolated. */
  name: string;
  /** Password. Comes from an environment variable, never from source. Never logged. */
  password: string;
  /**
   * Group role the login joins (and only that one): tt_app or tt_system. Any other name exists only so a test
   * can use its own throwaway group instead of altering the cluster-wide ones.
   */
  group: string;
  /**
   * The login's own connection URL, with `password` in it, when `password` is the plain password. An existing
   * role that can already connect with it keeps its password: no ALTER ROLE is sent, so the plain text travels
   * only when a login is created or its password rotated.
   */
  connectUrl?: string;
}

export class ProvisionError extends Error {
  readonly reason: FailureReason;

  constructor(message: string, reason: FailureReason) {
    super(message);
    this.name = 'ProvisionError';
    this.reason = reason;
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
    throw new ProvisionError(
      `Login for ${spec.group} needs a user name and a password in its URL`,
      'missing_credentials',
    );
  }
  if (RESERVED_LOGIN_NAMES.includes(spec.name.toLowerCase()) || /^pg_/i.test(spec.name)) {
    throw new ProvisionError(
      `Login role name for ${spec.group} is reserved: ${spec.name}`,
      'reserved_name',
    );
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
    throw new ProvisionError('The app and system logins must be different roles', 'same_role');
  }
  const client = new pg.Client({ connectionString: adminUrl });
  client.on('error', () => undefined);
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [PROVISION_LOCK_KEY]);
    try {
      for (const group of new Set(specs.map((spec) => spec.group))) {
        const { rowCount } = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [
          group,
        ]);
        if (!rowCount) {
          throw new ProvisionError(
            `Group role ${group} does not exist; run npm run db:migrate first`,
            'group_missing',
          );
        }
      }
      // Judge every role first, so a refusal changes nothing, not even for the specs before it.
      const adminUser = await currentUser(client);
      const existing = new Map<string, ExistingRoleFacts | null>();
      for (const spec of specs) {
        const facts = await readExistingRole(client, spec.name);
        existing.set(spec.name, facts);
        const problems = facts ? adoptionProblems(facts, spec.group, adminUser) : [];
        if (problems.length > 0) throw refusal(spec, problems);
      }
      for (const spec of specs) await provisionOne(client, spec, existing.get(spec.name) ?? null);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [PROVISION_LOCK_KEY]).catch(() => {
        // The connection closes next, which releases the lock anyway.
      });
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** What the cluster says about an existing role that provisioning is about to adopt. */
export interface ExistingRoleFacts {
  name: string;
  isSuperuser: boolean;
  bypassRls: boolean;
  createRole: boolean;
  createDb: boolean;
  replication: boolean;
  /** Roles the role is a direct member of. */
  memberOf: readonly string[];
  /** Owns any object in any database of the cluster (including a database itself). */
  ownsObjects: boolean;
}

/**
 * Why an existing role must not be adopted as the `group` login. Provisioning resets the password and
 * grants membership of the group; doing that to a role that is the admin connection itself, or that is
 * privileged, owns data or belongs to other roles would hand whoever knows the new password those
 * powers. Only a role that provisioning (or an operator doing the same) could have created is accepted:
 * a plain login in no group but `group`, owning nothing.
 */
export function adoptionProblems(
  facts: ExistingRoleFacts,
  group: LoginSpec['group'],
  adminUser: string,
): string[] {
  const problems: string[] = [];
  if (facts.name === adminUser) problems.push('is the role of the admin connection itself');
  const attributes = [
    facts.isSuperuser ? 'SUPERUSER' : '',
    facts.bypassRls ? 'BYPASSRLS' : '',
    facts.createRole ? 'CREATEROLE' : '',
    facts.createDb ? 'CREATEDB' : '',
    facts.replication ? 'REPLICATION' : '',
  ].filter((a) => a !== '');
  if (attributes.length > 0) problems.push(`has elevated attributes (${attributes.join(', ')})`);
  const others = facts.memberOf.filter((r) => r !== group);
  if (others.length > 0) problems.push(`is a member of other roles (${others.join(', ')})`);
  if (facts.ownsObjects) problems.push('owns objects');
  return problems;
}

async function readExistingRole(
  client: pg.Client,
  name: string,
): Promise<ExistingRoleFacts | null> {
  const { rows } = await client.query<ExistingRoleFacts>(
    `SELECT r.rolname AS name, r.rolsuper AS "isSuperuser", r.rolbypassrls AS "bypassRls",
            r.rolcreaterole AS "createRole", r.rolcreatedb AS "createDb", r.rolreplication AS replication,
            ARRAY (SELECT g.rolname::text FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
                    WHERE m.member = r.oid ORDER BY g.rolname::text) AS "memberOf",
            EXISTS (SELECT 1 FROM pg_shdepend d
                     WHERE d.refclassid = 'pg_authid'::regclass AND d.refobjid = r.oid
                       AND d.deptype = 'o') AS "ownsObjects"
       FROM pg_roles r WHERE r.rolname = $1`,
    [name],
  );
  return rows[0] ?? null;
}

// CREATE may state every restriction. For an existing role, adoptionProblems has already established that
// it has no elevated attribute; ALTER by a non-superuser must not even mention SUPERUSER, BYPASSRLS or
// REPLICATION (PostgreSQL treats mentioning them as an attempt to change them), so it does not.
const CREATE_ATTRS = 'LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT';
const ALTER_ATTRS = 'LOGIN NOCREATEDB NOCREATEROLE INHERIT';

async function provisionOne(
  client: pg.Client,
  spec: LoginSpec,
  existing: ExistingRoleFacts | null,
): Promise<void> {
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
  if (existing) {
    if (spec.connectUrl === undefined || !(await canConnect(spec.connectUrl))) await alter();
  } else {
    try {
      await create();
    } catch (error) {
      const code = error instanceof pg.DatabaseError ? error.code : undefined;
      if (code !== '42710' && code !== '23505') throw error;
      // Lost a create race against something outside the advisory lock: judge the role that appeared.
      const raced = await readExistingRole(client, spec.name);
      const problems = raced
        ? adoptionProblems(raced, spec.group, await currentUser(client))
        : ['appeared during provisioning'];
      if (problems.length > 0) throw refusal(spec, problems);
      await alter();
    }
  }
  const grant = await client.query<{ sql: string }>(
    `SELECT format('GRANT %I TO %I', $1::text, $2::text) AS sql`,
    [spec.group, spec.name],
  );
  await client.query(grant.rows[0]?.sql ?? '');
}

/** True when a connection with this URL succeeds; any failure, whatever the cause, is false. */
async function canConnect(url: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000 });
  client.on('error', () => undefined);
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function currentUser(client: pg.Client): Promise<string> {
  const { rows } = await client.query<{ u: string }>('SELECT current_user::text AS u');
  return rows[0]?.u ?? '';
}

const refusal = (spec: LoginSpec, problems: readonly string[]): ProvisionError =>
  new ProvisionError(
    `Refusing to adopt existing role ${spec.name} as the ${spec.group} login: ${problems.join('; ')}`,
    'unsafe_existing_role',
  );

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
