import {
  ConfigError,
  OidcClient,
  createDatabase,
  createLogger,
  loadAuthConfig,
  loadRuntimeConfig,
  type AuthConfig,
  type Database,
  type Env,
  type Logger,
  type RuntimeConfig,
} from '@texttorta/core';

export interface App {
  runtime: RuntimeConfig;
  auth: AuthConfig;
  db: Database;
  oidc: OidcClient;
  logger: Logger;
}

/**
 * Throws ConfigError listing every bad or missing variable by name, runtime and sign-in together, in one pass
 * (an operator fixes the whole list instead of discovering the sign-in variables one restart later).
 */
export function loadWebConfig(env: Env = process.env): {
  runtime: RuntimeConfig;
  auth: AuthConfig;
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
  if (runtime === undefined || auth === undefined) {
    // TT_ENV is read by both schemas: report it once.
    throw new ConfigError([...new Set(issues)]);
  }
  return { runtime, auth };
}

// Next.js bundles each route and page separately, so a module-level variable would give every route its own
// database pools. One App per process, shared through globalThis.
const holder = globalThis as typeof globalThis & {
  __texttortaApp?: Promise<App> | undefined;
};

async function create(): Promise<App> {
  const { runtime, auth } = loadWebConfig();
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
    oidc: new OidcClient({ config: auth }),
  };
}

/** The process-wide application services, created on first use (and again after a failed attempt). */
export function getApp(): Promise<App> {
  if (holder.__texttortaApp === undefined) {
    const attempt = create();
    holder.__texttortaApp = attempt;
    attempt.catch(() => {
      if (holder.__texttortaApp === attempt) holder.__texttortaApp = undefined;
    });
  }
  return holder.__texttortaApp;
}

/** Close the pools and forget the services (tests, graceful shutdown). */
export async function closeApp(): Promise<void> {
  const pending = holder.__texttortaApp;
  holder.__texttortaApp = undefined;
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
