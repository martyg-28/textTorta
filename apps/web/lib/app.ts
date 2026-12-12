import {
  OidcClient,
  createDatabase,
  createLogger,
  loadAuthConfig,
  loadRuntimeConfig,
  type AuthConfig,
  type Database,
  type Env,
  type IdentityProvider,
  type Logger,
  type RuntimeConfig,
} from '@texttorta/core';
import { createIdentityProvider } from '@texttorta/providers';

export interface App {
  runtime: RuntimeConfig;
  auth: AuthConfig;
  db: Database;
  oidc: OidcClient;
  identity: IdentityProvider;
  logger: Logger;
}

/** Throws ConfigError listing every bad variable by name. */
export function loadWebConfig(env: Env = process.env): {
  runtime: RuntimeConfig;
  auth: AuthConfig;
} {
  return { runtime: loadRuntimeConfig(env), auth: loadAuthConfig(env) };
}

// Next.js bundles each route and page separately, so a module-level variable would give every route its own
// database pools. One App per process, shared through globalThis.
const holder = globalThis as typeof globalThis & {
  __texttortaApp?: Promise<App> | undefined;
};

async function create(): Promise<App> {
  const { runtime, auth } = loadWebConfig();
  const logger = createLogger({ level: runtime.LOG_LEVEL });
  const db = await createDatabase(runtime);
  return {
    runtime,
    auth,
    db,
    logger,
    oidc: new OidcClient({ config: auth }),
    identity: createIdentityProvider(auth.identityProvider),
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
