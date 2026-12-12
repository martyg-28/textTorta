import { sweepStaleTestDatabases } from './packages/core/src/testing';

/** Runs once before the integration project: removes tt_test_* databases left by crashed runs. */
export default async function setup(): Promise<void> {
  const url = process.env.DATABASE_URL_ADMIN;
  // Without the variable the tests themselves fail loudly; the sweeper has nothing to do.
  if (url === undefined || url === '') return;
  await sweepStaleTestDatabases(url);
}
