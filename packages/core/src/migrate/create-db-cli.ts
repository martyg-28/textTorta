import { ConfigError } from '../config';
import { createDatabaseFromEnv } from './create-db';

createDatabaseFromEnv().then(
  (result) => {
    process.stdout.write(
      result.created
        ? `created database ${result.name}\n`
        : `database ${result.name} already exists\n`,
    );
  },
  (error: unknown) => {
    const message =
      error instanceof ConfigError
        ? error.message
        : error instanceof Error
          ? (error.stack ?? error.message)
          : String(error);
    process.stderr.write(`${message}\n`);
    process.exit(1);
  },
);
