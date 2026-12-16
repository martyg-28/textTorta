import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { runtimeUrlProblems, type RuntimeConfig } from '../config';
import { isRole, type Role } from '../rbac';
import { DatabaseUnavailableError, DomainError, isRetryable, mapPgError } from './errors';
import {
  DEFAULT_GROUP_ROLES,
  PostureError,
  evaluatePosture,
  readPosture,
  type GroupRoles,
} from './posture';
import { timedQuery } from './query-config';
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
  /**
   * The acting user's role in the agency, resolved by withTenant from an ACTIVE membership at the start
   * of the transaction (so callers do not re-derive it); null for a no-actor context. The database
   * re-checks the actor under its own locks on every write, so this is for the first line of defence.
   */
  readonly role: Role | null;
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<pg.QueryResult<R>>;
}

/**
 * Per-transaction time limits, applied with `SET LOCAL` semantics (they end with the transaction).
 * 0 disables a limit. Defaults: see DEFAULT_TENANT_TIMEOUTS.
 */
export interface TenantTimeouts {
  /** How long a statement waits for a lock before failing with 55P03 (a RetryableError). */
  lockTimeoutMs?: number;
  /** How long the transaction may sit idle between statements before the server kills the connection. */
  idleInTransactionTimeoutMs?: number;
  /** Longest a single statement may run. Raise it per call for long jobs. */
  statementTimeoutMs?: number;
}

export const DEFAULT_TENANT_TIMEOUTS = {
  lockTimeoutMs: 5_000,
  idleInTransactionTimeoutMs: 30_000,
  statementTimeoutMs: 30_000,
} as const satisfies Required<TenantTimeouts>;

/** Bounded retry of a whole withTenant call on RetryableError, with full-jitter exponential backoff. */
export interface RetryOptions {
  /** Total attempts including the first (default 3). */
  maxAttempts?: number | undefined;
  /** Backoff ceiling is `baseDelayMs * 2^(attempt-1)`, capped by maxDelayMs; the wait is random in it. */
  baseDelayMs?: number | undefined;
  maxDelayMs?: number | undefined;
}

export const DEFAULT_CONNECTION_TIMEOUT_MS = 5_000;

/**
 * Client-side bound added to the server-side statement timeout. Every query gets a `query_timeout` of
 * statement timeout + this margin, so the server's own timeout always fires first on a healthy connection and the
 * client gives up (and the pool discards the connection) only when the connection is black-holed: the server
 * cannot answer a statement timeout it never receives. Keepalive probes start after `KEEPALIVE_DELAY_MS`.
 */
export const QUERY_TIMEOUT_MARGIN_MS = 10_000;
export const KEEPALIVE_DELAY_MS = 10_000;

/** The client-side limit for a statement timeout: none when the server-side limit is disabled (0). */
const clientQueryTimeout = (statementTimeoutMs: number): number =>
  statementTimeoutMs === 0 ? MAX_TIMEOUT_MS : statementTimeoutMs + QUERY_TIMEOUT_MARGIN_MS;

export interface PoolOptions extends TenantTimeouts {
  /** Maximum connections per pool (default 10). */
  max?: number;
  /** Maximum connections of the system pool when it should differ from `max`. */
  maxSystem?: number;
  /**
   * How long a caller waits for a pooled connection (a free one, or a new one to be made) before failing with
   * DatabaseUnavailableError instead of hanging (default 5 000 ms). Applies to both pools.
   */
  connectionTimeoutMs?: number;
  /**
   * The group roles the app and system logins must belong to. Leave unset: the default is tt_app and tt_system.
   * It exists so a test that needs an unusual role setup can build its own throwaway group roles instead of
   * changing the cluster-wide ones.
   */
  groupRoles?: GroupRoles;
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
   *
   * The transaction is `BEGIN ISOLATION LEVEL READ COMMITTED`, with lock, idle-in-transaction and
   * statement timeouts. Before `fn` runs, the user must be an ACTIVE member of the agency, otherwise
   * DomainError('forbidden'); their role is passed as `client.role`. If the database answers COMMIT
   * with ROLLBACK (a failed statement whose error the callback swallowed), withTenant rejects with
   * TenantTransactionError instead of resolving. A dropped connection rejects too and the client is
   * discarded. Transient concurrency failures reject with RetryableError.
   */
  withTenant<T>(
    agencyId: string,
    userId: string,
    fn: (client: TenantClient) => Promise<T>,
    options?: TenantTimeouts,
  ): Promise<T>;
  /**
   * withTenant, run again from the start (a new transaction, the callback called again) when it fails with
   * a RetryableError (serialization failure, deadlock, lock timeout), up to `maxAttempts` times with
   * jittered backoff. Nothing else is retried. The callback must therefore be safe to run more than once:
   * its only side effects should be inside the transaction. Rejects with the last RetryableError when the
   * bound is reached.
   */
  withTenantRetry<T>(
    agencyId: string,
    userId: string,
    fn: (client: TenantClient) => Promise<T>,
    options?: TenantTimeouts & RetryOptions,
  ): Promise<T>;
  /**
   * Like withTenant but with no acting user: `app.user_id` is empty and `app.actor_kind` is the explicit
   * marker 'system' (an empty user id alone matches nothing). Reads work as usual; the policies refuse
   * every write and every app_* function refuses it, because there is no member to attribute and
   * authorise the action to.
   * For background work that only reads one agency's data (for example a worker preparing a job). Never
   * use it on behalf of a person.
   */
  withTenantNoActor<T>(
    agencyId: string,
    fn: (client: TenantClient) => Promise<T>,
    options?: TenantTimeouts,
  ): Promise<T>;
  /**
   * Readiness probe: `select 1` on both pools, and the role posture of both logins re-checked (at most once
   * per `POSTURE_RECHECK_MS`, so a burst of probes does no extra work). Rejects (a PostureError, or the
   * connection error, or a timeout) when the database cannot be used. `timeoutMs` bounds the whole call. Concurrent
   * calls share one probe, and no new probe starts while an earlier one is still unsettled.
   */
  ping(timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

/** How long a passed posture check is trusted by `Database.ping`. */
export const POSTURE_RECHECK_MS = 30_000;
export const DEFAULT_PING_TIMEOUT_MS = 2_000;

function makePool(
  connectionString: string,
  options: PoolOptions,
  max = options.max,
  statementTimeoutMs: number = DEFAULT_TENANT_TIMEOUTS.statementTimeoutMs,
): pg.Pool {
  const connectionTimeoutMillis = options.connectionTimeoutMs ?? DEFAULT_CONNECTION_TIMEOUT_MS;
  if (!Number.isInteger(connectionTimeoutMillis) || connectionTimeoutMillis < 1) {
    throw new RangeError('connectionTimeoutMs must be a positive integer');
  }
  const size = max ?? 10;
  if (!Number.isInteger(size) || size < 1)
    throw new RangeError('the pool size must be a positive integer');
  const pool = new pg.Pool({
    connectionString,
    max: size,
    connectionTimeoutMillis,
    // A connection that goes silent (a black-holed route, a failed-over host that never sends a reset) is
    // noticed by TCP keepalive and by the per-query limit, not after the operating system's retransmission
    // timeout (about 15 minutes).
    keepAlive: true,
    keepAliveInitialDelayMillis: KEEPALIVE_DELAY_MS,
    ...(statementTimeoutMs === 0 ? {} : { query_timeout: clientQueryTimeout(statementTimeoutMs) }),
  });
  // An error on an idle pooled client must not crash the process; the pool discards that client.
  pool.on('error', () => undefined);
  return pool;
}

/** withTenant resolved only because the database rolled the transaction back instead of committing. */
export class TenantTransactionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TenantTransactionError';
  }
}

const MAX_TIMEOUT_MS = 2_147_483_647;

function resolveTimeout(name: string, value: number | undefined, fallback: number): number {
  const v = value ?? fallback;
  if (!Number.isInteger(v) || v < 0 || v > MAX_TIMEOUT_MS) {
    throw new RangeError(`${name} must be an integer between 0 and ${MAX_TIMEOUT_MS} milliseconds`);
  }
  return v;
}

/** Defaults overridden by `overrides`, validated. */
export function resolveTenantTimeouts(
  defaults: TenantTimeouts,
  overrides: TenantTimeouts = {},
): Required<TenantTimeouts> {
  const pick = (key: keyof TenantTimeouts): number =>
    overrides[key] ?? defaults[key] ?? DEFAULT_TENANT_TIMEOUTS[key];
  return {
    lockTimeoutMs: resolveTimeout('lockTimeoutMs', pick('lockTimeoutMs'), 0),
    idleInTransactionTimeoutMs: resolveTimeout(
      'idleInTransactionTimeoutMs',
      pick('idleInTransactionTimeoutMs'),
      0,
    ),
    statementTimeoutMs: resolveTimeout('statementTimeoutMs', pick('statementTimeoutMs'), 0),
  };
}

export async function withTenantOn<T>(
  pool: pg.Pool,
  agencyId: string,
  userId: string | null,
  fn: (client: TenantClient) => Promise<T>,
  timeouts: TenantTimeouts = {},
): Promise<T> {
  const id = assertUuid(agencyId, 'agencyId');
  const actor = userId === null ? null : assertUuid(userId, 'userId');
  const limits = resolveTenantTimeouts({}, timeouts);
  const queryTimeout = clientQueryTimeout(limits.statementTimeoutMs);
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
    let client: pg.PoolClient;
    try {
      client = await pool.connect();
    } catch (cause) {
      scope.active = false;
      throw new DatabaseUnavailableError({ cause });
    }
    // pg-pool removes its own 'error' listener while a client is checked out, so without one a dropped
    // connection (server restart, pg_terminate_backend, idle-in-transaction timeout) while the callback is
    // awaiting something that is not a query would be an uncaught exception. Remember the failure instead.
    let broken: Error | undefined;
    const onClientError = (error: Error): void => {
      broken ??= error;
    };
    client.on('error', onClientError);
    try {
      await client.query(timedQuery('BEGIN ISOLATION LEVEL READ COMMITTED', queryTimeout));
      try {
        // Timeouts first, so they cover everything that follows. set_config(..., true) is SET LOCAL with
        // parameters: transaction-local, gone at COMMIT or ROLLBACK.
        await client.query(
          timedQuery(
            `select set_config('lock_timeout', $1, true),
                  set_config('idle_in_transaction_session_timeout', $2, true),
                  set_config('statement_timeout', $3, true),
                  set_config('app.agency_id', $4, true),
                  set_config('app.user_id', $5, true),
                  set_config('app.actor_kind', $6, true)`,
            queryTimeout,
            [
              String(limits.lockTimeoutMs),
              String(limits.idleInTransactionTimeoutMs),
              String(limits.statementTimeoutMs),
              id,
              actor ?? '',
              actor === null ? 'system' : 'user',
            ],
          ),
        );
        let role: Role | null = null;
        if (actor !== null) {
          // The row-level-security policies also require an active membership, so this read returns a
          // row only for one. Anyone else (removed, or a member of another agency) is refused here.
          const { rows } = await client.query<{ role: string }>(
            timedQuery(
              `select role from memberships where agency_id = $1 and user_id = $2 and status = 'active'`,
              queryTimeout,
              [id, actor],
            ),
          );
          const found = rows[0]?.role;
          if (!isRole(found)) throw new DomainError('forbidden');
          role = found;
        }
        let closed = false;
        const tenant: TenantClient = {
          agencyId: id,
          userId: actor,
          role,
          query: (text, values) => {
            if (closed) {
              return Promise.reject(
                new TenantContextError('TenantClient used after its withTenant call returned'),
              );
            }
            return client.query(timedQuery(text, queryTimeout, values));
          },
        };
        let result: T;
        try {
          result = await fn(tenant);
        } finally {
          closed = true;
        }
        if (broken !== undefined) throw broken;
        const committed = await client.query(timedQuery('COMMIT', queryTimeout));
        // PostgreSQL answers COMMIT of an aborted transaction with the tag ROLLBACK and no error: a
        // failed statement whose error the callback swallowed (or an un-awaited query that failed) would
        // otherwise make this resolve although every write was discarded.
        if (committed.command !== 'COMMIT') {
          throw new TenantTransactionError(
            `the transaction was rolled back by the database instead of committed (command tag ${String(committed.command)}): a statement failed and its error was not propagated; nothing was saved`,
          );
        }
        return result;
      } catch (error) {
        if (broken === undefined) {
          try {
            await client.query(timedQuery('ROLLBACK', queryTimeout));
          } catch (rollbackError) {
            // The connection is in an unknown state: destroy it instead of returning it to the pool.
            broken = rollbackError instanceof Error ? rollbackError : new Error('rollback failed');
          }
        }
        throw mapPgError(error);
      }
    } finally {
      scope.active = false;
      client.removeListener('error', onClientError);
      // A discarded client may still emit while it is torn down; with no listener that would crash.
      if (broken !== undefined) client.on('error', () => undefined);
      client.release(broken);
    }
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Run `attempt` again from the start while it fails with a RetryableError, at most `maxAttempts` times. */
export async function retryOnConflict<T>(
  attempt: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 25;
  const maxDelayMs = options.maxDelayMs ?? 500;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError('maxAttempts must be an integer >= 1');
  }
  if (baseDelayMs < 0 || maxDelayMs < 0) throw new RangeError('delays must be >= 0');
  for (let n = 1; ; n++) {
    try {
      return await attempt();
    } catch (error) {
      if (!isRetryable(error) || n >= maxAttempts) throw error;
      await sleep(Math.random() * Math.min(maxDelayMs, baseDelayMs * 2 ** (n - 1)));
    }
  }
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
  const defaults = resolveTenantTimeouts(options);
  const groups = options.groupRoles ?? DEFAULT_GROUP_ROLES;
  // Validated before the first pool exists, so a bad size cannot leave a pool open.
  for (const size of [options.max, options.maxSystem]) {
    if (size !== undefined && (!Number.isInteger(size) || size < 1)) {
      throw new RangeError('the pool size must be a positive integer');
    }
  }
  const app = makePool(config.DATABASE_URL, options, options.max, defaults.statementTimeoutMs);
  const systemPool = makePool(
    config.DATABASE_URL_SYSTEM,
    options,
    options.maxSystem ?? options.max,
    defaults.statementTimeoutMs,
  );
  try {
    const [appPosture, systemPosture] = await Promise.all([
      readPosture(app),
      readPosture(systemPool),
    ]);
    const problems = [
      ...evaluatePosture(appPosture, groups.app, 'tt_app'),
      ...evaluatePosture(systemPosture, groups.system, 'tt_system'),
    ];
    if (appPosture.user === systemPosture.user) {
      problems.push('the app and system pools must connect as different users');
    }
    if (problems.length > 0) throw new PostureError(problems);
  } catch (error) {
    await Promise.allSettled([app.end(), systemPool.end()]);
    // A database that cannot be reached (refused, hung until the connection timeout, reset) is the transient
    // DatabaseUnavailableError, which the API answers 503 with Retry-After; a posture problem or anything else
    // is reported as it is.
    throw mapPgError(error);
  }
  let lastPosture = Date.now();
  let pingFlight: Promise<void> | undefined;
  let pingStarted = 0;
  return {
    app,
    systemPool,
    system: createSystemApi(systemPool, defaults),
    withTenant: async (agencyId, userId, fn, opts) =>
      withTenantOn(
        app,
        agencyId,
        assertUuid(userId, 'userId'),
        fn,
        resolveTenantTimeouts(defaults, opts),
      ),
    withTenantRetry: async (agencyId, userId, fn, opts = {}) => {
      const { maxAttempts, baseDelayMs, maxDelayMs, ...timeouts } = opts;
      const uid = assertUuid(userId, 'userId');
      const limits = resolveTenantTimeouts(defaults, timeouts);
      return retryOnConflict(() => withTenantOn(app, agencyId, uid, fn, limits), {
        maxAttempts,
        baseDelayMs,
        maxDelayMs,
      });
    },
    withTenantNoActor: (agencyId, fn, opts) =>
      withTenantOn(app, agencyId, null, fn, resolveTenantTimeouts(defaults, opts)),
    async ping(timeoutMs = DEFAULT_PING_TIMEOUT_MS) {
      // Single flight: callers that arrive while a probe is running share it (its two `select 1` queries and the
      // posture re-check run once), and a probe that outlives its callers' timeouts is NOT followed by another
      // one until it has settled, so a stalled database cannot pile queued probes up behind the pool. The
      // probe's queries carry their own client-side `query_timeout` (the caller's timeout), so a black-holed
      // connection ends the probe by itself, and a flight older than twice the timeout is abandoned: the next
      // call starts a fresh probe, which takes another connection from the pool.
      if (pingFlight !== undefined && Date.now() - pingStarted > 2 * timeoutMs) {
        pingFlight = undefined;
      }
      if (pingFlight === undefined) {
        pingStarted = Date.now();
        pingFlight = (async () => {
          await Promise.all([
            app.query(timedQuery('select 1', timeoutMs)),
            systemPool.query(timedQuery('select 1', timeoutMs)),
          ]);
          if (Date.now() - lastPosture >= POSTURE_RECHECK_MS) {
            const [a, s] = await Promise.all([
              readPosture(app, timeoutMs),
              readPosture(systemPool, timeoutMs),
            ]);
            const problems = [
              ...evaluatePosture(a, groups.app, 'tt_app'),
              ...evaluatePosture(s, groups.system, 'tt_system'),
            ];
            if (a.user === s.user)
              problems.push('the app and system pools must connect as different users');
            if (problems.length > 0) throw new PostureError(problems);
            lastPosture = Date.now();
          }
        })();
      }
      const work = pingFlight;
      const clear = (): void => {
        if (pingFlight === work) pingFlight = undefined;
      };
      work.then(clear, clear);
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DatabaseUnavailableError()), timeoutMs);
      });
      try {
        await Promise.race([work, timeout]);
      } finally {
        clearTimeout(timer);
      }
    },
    async close() {
      await Promise.all([app.end(), systemPool.end()]);
    },
  };
}
