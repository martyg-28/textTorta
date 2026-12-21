import { runMigrationTask } from './migrate-task';

runMigrationTask().catch((error: unknown) => {
  // The message only: a connection error's stack may echo connection details.
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
