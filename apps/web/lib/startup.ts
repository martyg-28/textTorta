import { ConfigError } from '@texttorta/core';
import { loadWebConfig } from './app';

/** Validate the whole configuration; on failure print the offending variable names (never values) and exit 1. */
export function checkStartupConfig(env: NodeJS.ProcessEnv = process.env): void {
  try {
    const { auth } = loadWebConfig(env);
    console.info(
      JSON.stringify({
        level: 'info',
        msg: 'configuration valid',
        tt_env: auth.env,
        issuer_host: new URL(auth.issuer).host,
        identity_provider: auth.identityProvider.kind,
      }),
    );
  } catch (error) {
    const issues =
      error instanceof ConfigError ? error.issues : ['configuration could not be loaded'];
    console.error(
      JSON.stringify({ level: 'fatal', msg: 'refusing to start: invalid configuration', issues }),
    );
    process.exit(1);
  }
}
