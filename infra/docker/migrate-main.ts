import { logFailure } from '@texttorta/core';
import { runMigrationTask } from './migrate-task';

runMigrationTask().catch((error: unknown) => {
  // The error's name, kind, code and class only: a connection error's text may echo connection details.
  logFailure('migration failed', error);
  process.exit(1);
});
