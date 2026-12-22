import {
  ConfigError,
  OidcClient,
  createDatabase,
  createLogger,
  loadAuthConfig,
  loadMessaging,
  loadRuntimeConfig,
  type AuthConfig,
  type Database,
  type Env,
  type Logger,
  type Messaging,
  type RuntimeConfig,
} from '@texttorta/core';
import { HttpError } from './errors';

export interface App {
  runtime: RuntimeConfig;
  auth: AuthConfig;
  db: Database;
  oidc: OidcClient;
  logger: Logger;
  /** The SMS provider, the environment half of the live-send gate and the webhook key. */
  messaging: Messaging;
}

/**
 * Throws ConfigError listing every bad or missing variable by name, runtime and sign-in together, in one pass
 * (an operator fixes the whole list instead of discovering the sign-in variables one restart later).
 */
export function loadWebConfig(env: Env = process.env): {
  runtime: RuntimeConfig;
  auth: AuthConfig;
  messaging: Messaging;
} {
  const issues: string[] = [];
  const attempt = <T>(load: (e: Env) => T): T | undefined => {
    try {
      return load(env);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      issues.push(...error.issues);
      return undefined;
    }
  };
  const runtime = attempt(loadRuntimeConfig);
  const auth = attempt(loadAuthConfig);
  const messaging = attempt(loadMessaging);
  if (runtime === undefined || auth === undefined || messaging === undefined) {
    // TT_ENV is read by both schemas: report it once.
    throw new ConfigError([...new Set(issues)]);
  }
  return { runtime, auth, messaging };
}

// Next.js bundles each route and page separately, so a module-level variable would give every route its own
// database pools. One App per process, shared through globalThis.
interface Lifecycle {
  /** A shutdown signal arrived: no new pools, /api/ready answers 503, the pools close once requests are done. */
  draining: boolean;
  /** The pools are closed (or being closed): getApp refuses. */
  closed: boolean;
  /** Requests inside `run()`, and page data reads inside `withInFlight()` (getViewer, the invite page), right now. */
  inFlight: number;
  /** Set once the drain has started: resolves when the pools are closed. */
  finished?: Promise<void>;
  /** Called when the last in-flight request ends while draining. */
  onIdle?: (() => void) | undefined;
  graceTimer?: NodeJS.Timeout;
}

const holder = globalThis as typeof globalThis & {
  __texttortaApp?: Promise<App> | undefined;
  __texttortaLife?: Lifecycle;
};

const life = (): Lifecycle =>
  (holder.__texttortaLife ??= { draining: false, closed: false, inFlight: 0 });

const serviceUnavailable = (): HttpError =>
  new HttpError({
    status: 503,
    code: 'service_unavailable',
    message: 'The service is shutting down. Try again.',
    retryAfter: 1,
  });

async function create(): Promise<App> {
  const { runtime, auth, messaging } = loadWebConfig();
  const logger = createLogger({ level: runtime.LOG_LEVEL });
  const db = await createDatabase(runtime, {
    connectionTimeoutMs: runtime.DB_CONNECTION_TIMEOUT_MS,
    max: runtime.DB_POOL_MAX,
    maxSystem: runtime.DB_POOL_MAX_SYSTEM,
  });
  return {
    runtime,
    auth,
    db,
    logger,
    messaging,
    oidc: new OidcClient({ config: auth }),
  };
}

/**
 * The process-wide application services, created on first use (and again after a failed attempt). Once a
 * shutdown has begun nothing new is built: a request that needs services which do not exist yet, or whose pools
 * are already closed, is refused with a 503 `service_unavailable` HttpError (a request that arrives while the
 * drain is still running is served from the existing pools).
 */
export function getApp(): Promise<App> {
  const state = life();
  if (state.closed) return Promise.reject(serviceUnavailable());
  if (holder.__texttortaApp === undefined) {
    if (state.draining) return Promise.reject(serviceUnavailable());
    const attempt = create();
    holder.__texttortaApp = attempt;
    attempt.catch(() => {
      if (holder.__texttortaApp === attempt) holder.__texttortaApp = undefined;
    });
  }
  return holder.__texttortaApp;
}

/** True once a shutdown signal has been handled (the readiness probe answers 503 from then on). */
export const isDraining = (): boolean => life().draining;

/**
 * Count one request as in flight until the returned function is called (exactly once). The pools are not
 * closed while a request is counted; when the last one ends during a drain they are closed at once.
 */
export function trackRequest(): () => void {
  const state = life();
  state.inFlight += 1;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    state.inFlight -= 1;
    if (state.inFlight === 0 && state.draining) state.onIdle?.();
  };
}

/**
 * Run `work` counted as in flight: a shutdown drain waits for it before it closes the pools, so a server-rendered
 * page whose data access is several queries (getViewer, the invite lookup) is not cut between them. Only the data
 * access is counted, not the React rendering that follows it.
 */
export async function withInFlight<T>(work: () => Promise<T>): Promise<T> {
  const finished = trackRequest();
  try {
    return await work();
  } finally {
    finished();
  }
}

export const DEFAULT_SHUTDOWN_GRACE_MS = 10_000;

async function closePools(): Promise<void> {
  const state = life();
  state.closed = true;
  const pending = holder.__texttortaApp;
  holder.__texttortaApp = undefined;
  if (pending === undefined) return;
  const app = await pending.catch(() => undefined);
  await app?.db.close();
}

/**
 * Begin a graceful shutdown. Marks the process as draining (readiness 503, getApp never builds new pools) and
 * closes the pools when no request is in flight any more, or after `graceMs` at the latest. Next.js keeps
 * serving the requests it already accepted while it drains, and those often need several queries: closing the
 * pools at the signal would fail them half way ("Cannot use a pool after calling end"). Idempotent; resolves
 * when the pools are closed.
 */
export function beginShutdown(graceMs: number = DEFAULT_SHUTDOWN_GRACE_MS): Promise<void> {
  const state = life();
  if (state.finished !== undefined) return state.finished;
  state.draining = true;
  state.finished = new Promise<void>((resolve, reject) => {
    let started = false;
    const close = (): void => {
      if (started) return;
      started = true;
      clearTimeout(state.graceTimer);
      state.onIdle = undefined;
      closePools().then(resolve, reject);
    };
    state.onIdle = close;
    // unref: the timer alone must not keep the process alive once Next has finished draining and exits.
    state.graceTimer = setTimeout(close, graceMs);
    state.graceTimer.unref();
    if (state.inFlight === 0) close();
  });
  return state.finished;
}

/** Close the pools and forget the services (tests). Also resets the shutdown state so a test can start over. */
export async function closeApp(): Promise<void> {
  const state = life();
  clearTimeout(state.graceTimer);
  const pending = holder.__texttortaApp;
  holder.__texttortaApp = undefined;
  holder.__texttortaLife = { draining: false, closed: false, inFlight: 0 };
  if (pending === undefined) return;
  const app = await pending.catch(() => undefined);
  await app?.db.close();
}

/**
 * Test seam: use `app` (real database, a log stream the test can read, a recording identity provider) instead
 * of building one from the environment. Never called by application code.
 */
export function installApp(app: App): void {
  holder.__texttortaApp = Promise.resolve(app);
}
