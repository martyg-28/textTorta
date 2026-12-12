import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { runtimeUrlProblems, type RuntimeConfig } from '../config';
import { mapPgError } from './errors';
import { PostureError, evaluatePosture, readPosture } from './posture';
import { createSystemApi, type SystemApi } from './system';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && UUID_RE.test(value);

/** Normalised (lower-case) UUID, or throws. Used before any identifier reaches the database. */
export function assertUuid(value: unknown, label = 'id'): string {
  if (!isUuid(value)) throw new TypeError(`${label} must be a UUID`);
  return value.toLowerCase();
}

/** Misuse of the tenant context: using a TenantClient after its transaction ended, or nesting withTenant. */
export class TenantContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TenantContextError';
  }
}

interface TenantScope {
  readonly pool: pg.Pool;
  active: boolean;
}

/** The withTenant call the current async flow is running inside, if any. */
const tenantScope = new AsyncLocalStorage<TenantScope>();

/**
 * The only handle repositories get inside `withTenant`: it can run queries but cannot release,
 * commit or roll back the transaction that carries the tenant context. It is valid only until the
 * `withTenant` callback settles: afterwards every `query` rejects with TenantContextError, so a stray
 * un-awaited query cannot run on a pooled connection that already belongs to another tenant.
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
  // Checked before connecting: with a small pool a nested call would otherwise wait forever for the
  // connection its own caller holds, and with a large one it would silently run in a second transaction
  // that sees nothing of the first.
  const outer = tenantScope.getStore();
  if (outer?.active === true && outer.pool === pool) {
    throw new TenantContextError(
      'withTenant cannot be nested: use the TenantClient you were given, or finish the outer call first',
    );
  }
  const scope: TenantScope = { pool, active: true };
  return tenantScope.run(scope, async () => {
    const client = await pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      try {
        await client.query(
          "select set_config('app.agency_id', $1, true), set_config('app.user_id', $2, true)",
          [id, actor ?? ''],
        );
        let closed = false;
        const tenant: TenantClient = {
          agencyId: id,
          userId: actor,
          query: (text, values) => {
            if (closed) {
              return Promise.reject(
                new TenantContextError('TenantClient used after its withTenant call returned'),
              );
            }
            return client.query(text, values === undefined ? undefined : [...values]);
          },
        };
        let result: T;
        try {
          result = await fn(tenant);
        } finally {
          closed = true;
        }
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
      scope.active = false;
      client.release(broken);
    }
  });
}

/**
 * Open the app and system pools and check, with the database itself, that they are what they claim to
 * be, in every TT_ENV. Fails (PostureError, after closing both pools) unless each pool's role is an
 * unprivileged member of exactly its group role that owns nothing, and the two pools use different
 * users. Connection strings that override user, password or host through query parameters, or name no
 * user, are refused before anything connects.
 */
export async function createDatabase(
  config: Pick<RuntimeConfig, 'DATABASE_URL' | 'DATABASE_URL_SYSTEM'>,
  options: PoolOptions = {},
): Promise<Database> {
  const urlProblems = [
    ...runtimeUrlProblems(config.DATABASE_URL).map((p) => `DATABASE_URL ${p}`),
    ...runtimeUrlProblems(config.DATABASE_URL_SYSTEM).map((p) => `DATABASE_URL_SYSTEM ${p}`),
  ];
  if (urlProblems.length > 0) throw new PostureError(urlProblems);
  const app = makePool(config.DATABASE_URL, options);
  const systemPool = makePool(config.DATABASE_URL_SYSTEM, options);
  try {
    const [appPosture, systemPosture] = await Promise.all([
      readPosture(app),
      readPosture(systemPool),
    ]);
    const problems = [
      ...evaluatePosture(appPosture, 'tt_app'),
      ...evaluatePosture(systemPosture, 'tt_system'),
    ];
    if (appPosture.user === systemPosture.user) {
      problems.push('the app and system pools must connect as different users');
    }
    if (problems.length > 0) throw new PostureError(problems);
  } catch (error) {
    await Promise.allSettled([app.end(), systemPool.end()]);
    throw error;
  }
  return {
    app,
    systemPool,
    system: createSystemApi(systemPool),
    withTenant: async (agencyId, userId, fn) =>
      withTenantOn(app, agencyId, assertUuid(userId, 'userId'), fn),
    withTenantNoActor: (agencyId, fn) => withTenantOn(app, agencyId, null, fn),
    async close() {
      await Promise.all([app.end(), systemPool.end()]);
    },
  };
}
