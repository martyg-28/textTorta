import { ConfigError, isCognitoIssuer } from '@texttorta/core';
import { loadWebConfig } from './app';

/** Validate the whole configuration; on failure print the offending variable names (never values) and exit 1. */
export function checkStartupConfig(env: NodeJS.ProcessEnv = process.env): void {
  try {
    const { auth } = loadWebConfig(env);
    // Only when the issuer really is a non-Cognito one: the flag alone changes nothing for a Cognito issuer.
    if (auth.testIssuerAllowed && !isCognitoIssuer(auth.issuer)) {
      // On every boot, on purpose: a production build that accepts a test identity provider can be signed in to
      // as anyone, so whoever reads the logs must be able to see it.
      console.warn(
        JSON.stringify({
          level: 'warn',
          msg: 'WARNING: THE TEST IDENTITY PROVIDER EXEMPTION IS ACTIVE (TT_ENV=test and TT_ALLOW_TEST_ISSUER=1 on a production build). ANYONE WHO CONTROLS THE ISSUER CAN SIGN IN AS ANY USER. NEVER RUN THIS WITH REAL DATA.',
          issuer_host: new URL(auth.issuer).host,
        }),
      );
    }
    console.info(
      JSON.stringify({
        level: 'info',
        msg: 'configuration valid',
        tt_env: auth.env,
        issuer_host: new URL(auth.issuer).host,
        test_issuer_allowed: auth.testIssuerAllowed,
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
