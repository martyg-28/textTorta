import { logFailure, logLine } from '../logger';
import { createDatabaseFromEnv } from './create-db';

// Fixed strings only: the database name is configuration and is not logged.
createDatabaseFromEnv().then(
  (result) => {
    if (result.created) logLine('info', 'database created');
    else logLine('info', 'database already exists');
  },
  (error: unknown) => {
    logFailure('database creation failed', error);
    process.exit(1);
  },
);
