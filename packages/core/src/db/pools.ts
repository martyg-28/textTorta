import pg from 'pg';
import type { RuntimeConfig } from '../config';
import { mapPgError } from './errors';
import { createSystemApi, type SystemApi } from './system';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && UUID_RE.test(value);

/** Normalised (lower-case) UUID, or throws. Used before any identifier reaches the database. */
export function assertUuid(value: unknown, label = 'id'): string {
  if (!isUuid(value)) throw new TypeError(`${label} must be a UUID`);
  return value.toLowerCase();
}

/**
 * The only handle repositories get inside `withTenant`: it can run queries but cannot release,
 * commit or roll back the transaction that carries the tenant context.
 */
export interface TenantClient {
  readonly agencyId: string;
  /** The acting user, or null for a no-actor context (see Database.withTenantNoActor). */
  readonly userId: string | null;
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<pg.QueryResult<R>>;
}

export interface PoolOptions {
  /** Maximum connections per pool (default 10). */
  max?: number;
}

export interface Database {
  /** Runtime pool connecting as a tt_app login. Tenant work goes through withTenant. */
  readonly app: pg.Pool;
  /** Pool connecting as a tt_system login. Used only by `system`. */
  readonly systemPool: pg.Pool;
  /** The enumerated cross-tenant operations. */
  readonly system: SystemApi;
  /**
   * Run `fn` in one transaction on the app pool with the tenant context set to `agencyId` and the
   * acting user to `userId`. Both settings are transaction-local (`set_config(..., true)`), so they
   * cannot outlive the transaction and cannot leak to the next user of the pooled connection. The
   * database derives the agency and the actor of every write from them (the app_* functions), so they
   * must come from the authenticated session, never from request input. Commits when `fn` resolves,
   * rolls back when it throws.
   */
  withTenant<T>(
    agencyId: string,
    userId: string,
    fn: (client: TenantClient) => Promise<T>,
  ): Promise<T>;
  /**
   * Like withTenant but with no acting user (`app.user_id` is empty). Reads work as usual; every app_*
   * write function refuses it, because there is no member to attribute and authorise the action to.
   * For background work that only reads one agency's data (for example a worker preparing a job). Never
   * use it on behalf of a person.
   */
  withTenantNoActor<T>(agencyId: string, fn: (client: TenantClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

function makePool(connectionString: string, options: PoolOptions): pg.Pool {
  const pool = new pg.Pool({ connectionString, max: options.max ?? 10 });
  // An error on an idle pooled client must not crash the process; the pool discards that client.
  pool.on('error', () => undefined);
  return pool;
}

export async function withTenantOn<T>(
  pool: pg.Pool,
  agencyId: string,
  userId: string | null,
  fn: (client: TenantClient) => Promise<T>,
): Promise<T> {
  const id = assertUuid(agencyId, 'agencyId');
  const actor = userId === null ? null : assertUuid(userId, 'userId');
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    try {
      await client.query(
        "select set_config('app.agency_id', $1, true), set_config('app.user_id', $2, true)",
        [id, actor ?? ''],
      );
      const tenant: TenantClient = {
        agencyId: id,
        userId: actor,
        query: (text, values) => client.query(text, values === undefined ? undefined : [...values]),
      };
      const result = await fn(tenant);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        // The connection is in an unknown state: destroy it instead of returning it to the pool.
        broken = rollbackError instanceof Error ? rollbackError : new Error('rollback failed');
      }
      throw mapPgError(error);
    }
  } finally {
    client.release(broken);
  }
}

export function createDatabase(
  config: Pick<RuntimeConfig, 'DATABASE_URL' | 'DATABASE_URL_SYSTEM'>,
  options: PoolOptions = {},
): Database {
  const app = makePool(config.DATABASE_URL, options);
  const systemPool = makePool(config.DATABASE_URL_SYSTEM, options);
  return {
    app,
    systemPool,
    system: createSystemApi(systemPool),
    withTenant: (agencyId, userId, fn) =>
      withTenantOn(app, agencyId, assertUuid(userId, 'userId'), fn),
    withTenantNoActor: (agencyId, fn) => withTenantOn(app, agencyId, null, fn),
    async close() {
      await Promise.all([app.end(), systemPool.end()]);
    },
  };
}
