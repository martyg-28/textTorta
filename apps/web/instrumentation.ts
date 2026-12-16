/**
 * Runs once when the server process starts. A process with invalid configuration (in particular
 * TT_ENV=production with an issuer that is not an Amazon Cognito user pool) must not serve requests, so
 * it exits instead of limping along.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  // `next build` imports the app to collect page data without the runtime environment.
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  const { checkStartupConfig } = await import('./lib/startup');
  checkStartupConfig();
  const { installShutdownHooks } = await import('./lib/shutdown');
  installShutdownHooks();
}
