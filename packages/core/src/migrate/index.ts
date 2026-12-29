import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import type { FailureReason } from '../logger/fields';

/** Constant key for pg_advisory_lock; serialises concurrent migration runs on one database. */
export const ADVISORY_LOCK_KEY = 7_409_113_002;

const FILE_RE = /^(\d{4})_([a-z0-9][a-z0-9_]*)\.sql$/;

export interface MigrationFailure {
  reason: FailureReason;
  /** The file concerned, when the failure is about one. */
  migration?: string;
  /** The database error underneath, when there is one; its SQLSTATE is kept and logged, never its text. */
  cause?: unknown;
}

/**
 * A migration run that was refused or failed. The message is for a terminal; `reason`, `migration` and
 * `sqlstate` are what the command-line entrypoints log (see errorFields).
 */
export class MigrationError extends Error {
  readonly reason: FailureReason;
  readonly migration: string | undefined;
  readonly sqlstate: string | undefined;

  constructor(message: string, failure: MigrationFailure) {
    super(message, failure.cause === undefined ? undefined : { cause: failure.cause });
    this.name = 'MigrationError';
    this.reason = failure.reason;
    this.migration = failure.migration;
    const code = (failure.cause as { code?: unknown } | undefined)?.code;
    this.sqlstate = typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
  }
}

export interface MigrationFile {
  version: number;
  name: string;
  filename: string;
  checksum: string;
  sql: string;
  /** Run outside a transaction (first line `-- migrate:no-transaction`). */
  noTransaction: boolean;
}

export interface MigrateResult {
  /** Filenames applied by this run, in order. Empty when nothing was pending. */
  applied: string[];
}

export interface MigrateOptions {
  databaseUrl: string;
  /** Directory holding NNNN_name.sql files. See resolveMigrationsDir for the default. */
  dir?: string;
  /** `SET LOCAL lock_timeout` for each migration. Default 10 000 ms. */
  lockTimeoutMs?: number;
  /** Longest wait for the advisory lock that serialises runs. Default 60 000 ms. */
  advisoryLockTimeoutMs?: number;
  onApply?: (migration: MigrationFile) => void;
  /**
   * The configured AUTH_ISSUER. Migration 0034 reads it (as `texttorta.auth_issuer`) to bind users that were
   * stored before issuers were; without it those rows stay unbound and nobody can sign in to them.
   */
  authIssuer?: string;
}

/**
 * Migration directory: the explicit argument, else MIGRATIONS_DIR, else <cwd>/db/migrations.
 * Deliberately independent of where this code is installed or bundled.
 */
export function resolveMigrationsDir(
  explicit?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  cwd: string = process.cwd(),
): string {
  if (explicit !== undefined && explicit !== '') return explicit;
  const fromEnv = env.MIGRATIONS_DIR;
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  return path.join(cwd, 'db', 'migrations');
}

const NO_TRANSACTION_DIRECTIVE = '-- migrate:no-transaction';

/** True when the first line of the file is the `-- migrate:no-transaction` directive. */
export function hasNoTransactionDirective(sql: string): boolean {
  const firstLine = sql.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0] ?? '';
  return firstLine.trim() === NO_TRANSACTION_DIRECTIVE;
}

const STATEMENT_DIRECTIVE = /^-- migrate:statement[ \t]*$/m;

/**
 * The statements of a no-transaction file: the text between lines that read exactly `-- migrate:statement`
 * (a file without such a line is one statement). Each is sent as its own simple query, because a command
 * such as CREATE INDEX CONCURRENTLY cannot share a query string with another statement.
 */
export function splitNoTransactionStatements(sql: string): string[] {
  return sql
    .split(new RegExp(STATEMENT_DIRECTIVE, 'gm'))
    .filter((part) => part.replace(/^[ \t]*--.*$/gm, '').trim() !== '');
}

export function checksumOf(sql: string): string {
  return createHash('sha256').update(sql, 'utf8').digest('hex');
}

export async function loadMigrationFiles(dir: string): Promise<MigrationFile[]> {
  const entries = (await readdir(dir)).filter((f) => !f.startsWith('.')).sort();
  const files: MigrationFile[] = [];
  for (const filename of entries) {
    const match = FILE_RE.exec(filename);
    if (!match) {
      throw new MigrationError(`Invalid migration filename "${filename}": expected NNNN_name.sql`, {
        reason: 'invalid_filename',
      });
    }
    const sql = await readFile(path.join(dir, filename), 'utf8');
    files.push({
      version: Number(match[1]),
      name: match[2] as string,
      filename,
      checksum: checksumOf(sql),
      sql,
      noTransaction: hasNoTransactionDirective(sql),
    });
  }
  files.sort((a, b) => a.version - b.version);
  for (let i = 1; i < files.length; i++) {
    const prev = files[i - 1] as MigrationFile;
    const cur = files[i] as MigrationFile;
    if (prev.version === cur.version) {
      throw new MigrationError(
        `Duplicate migration version ${cur.version}: ${prev.filename} and ${cur.filename}`,
        { reason: 'duplicate_version', migration: cur.filename },
      );
    }
  }
  return files;
}

interface AppliedRow {
  version: number;
  name: string;
  checksum: string;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function acquireAdvisoryLock(client: pg.Client, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { rows } = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [ADVISORY_LOCK_KEY],
    );
    if (rows[0]?.locked) return;
    if (Date.now() >= deadline) {
      throw new MigrationError(
        `Timed out after ${timeoutMs} ms waiting for the migration advisory lock; ` +
          'another migration run may be in progress.',
        { reason: 'lock_timeout' },
      );
    }
    await sleep(100);
  }
}

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Apply pending migrations in numeric order, each in its own transaction (unless the file starts with
 * `-- migrate:no-transaction`). A session-level advisory lock, acquired with a bounded wait, makes
 * concurrent runs safe: the second run waits, then finds nothing pending. Before anything is applied the
 * runner aborts if an applied migration changed, was renamed, or is missing, or if a pending migration
 * is numbered below the highest applied version.
 *
 * A no-transaction file is not atomic with its bookkeeping row. It is sent as one simple query, or, when it
 * holds lines that read `-- migrate:statement`, as one simple query per part between those lines, in order;
 * a failure stops at that part. Every part must be idempotent (for example CREATE INDEX CONCURRENTLY IF NOT
 * EXISTS, preceded by a part that drops the index when an interrupted build left it invalid), because a
 * failed file is run again from its first part.
 */
export async function migrate(options: MigrateOptions): Promise<MigrateResult> {
  const dir = resolveMigrationsDir(options.dir);
  const lockTimeoutMs = Math.trunc(options.lockTimeoutMs ?? 10_000);
  const advisoryLockTimeoutMs = options.advisoryLockTimeoutMs ?? 60_000;
  const files = await loadMigrationFiles(dir);
  const client = new pg.Client({ connectionString: options.databaseUrl });
  // Without a listener, an idle-connection error would crash the process.
  client.on('error', () => undefined);
  await client.connect();
  try {
    await acquireAdvisoryLock(client, advisoryLockTimeoutMs);
    try {
      await client.query("SELECT set_config('texttorta.auth_issuer', $1, false)", [
        options.authIssuer ?? '',
      ]);
      await client.query(`
        CREATE TABLE IF NOT EXISTS public.schema_migrations (
          version     integer     PRIMARY KEY,
          name        text        NOT NULL,
          checksum    text        NOT NULL,
          applied_at  timestamptz NOT NULL DEFAULT now()
        )`);
      const { rows } = await client.query<AppliedRow>(
        'SELECT version, name, checksum FROM public.schema_migrations ORDER BY version',
      );
      const byVersion = new Map(files.map((f) => [f.version, f]));
      for (const row of rows) {
        const label = `${String(row.version).padStart(4, '0')}_${row.name}`;
        const file = byVersion.get(row.version);
        if (!file) {
          throw new MigrationError(`Migration ${label} is applied but its file is missing`, {
            reason: 'missing',
            migration: `${label}.sql`,
          });
        }
        if (file.name !== row.name) {
          throw new MigrationError(
            `Name mismatch for applied migration version ${row.version}: ` +
              `recorded "${row.name}", file is "${file.name}". Applied migrations must not be renamed.`,
            { reason: 'renamed', migration: file.filename },
          );
        }
        if (file.checksum !== row.checksum) {
          throw new MigrationError(
            `Checksum mismatch for applied migration ${file.filename}: ` +
              `recorded ${row.checksum}, file is ${file.checksum}. Applied migrations must not be edited; add a new one.`,
            { reason: 'checksum_mismatch', migration: file.filename },
          );
        }
      }
      const appliedVersions = new Set(rows.map((r) => r.version));
      const highestApplied = rows.reduce((max, r) => Math.max(max, r.version), 0);
      const pending = files.filter((f) => !appliedVersions.has(f.version));
      for (const file of pending) {
        if (file.version < highestApplied) {
          throw new MigrationError(
            `Pending migration ${file.filename} is numbered below the highest applied version ` +
              `${highestApplied}. Renumber it above ${highestApplied}.`,
            { reason: 'out_of_order', migration: file.filename },
          );
        }
      }
      const applied: string[] = [];
      for (const file of pending) {
        try {
          if (file.noTransaction) {
            await client.query(`SET lock_timeout = ${lockTimeoutMs}`);
            try {
              for (const statement of splitNoTransactionStatements(file.sql)) {
                await client.query(statement);
              }
            } finally {
              await client.query('RESET lock_timeout').catch(() => undefined);
            }
            await record(client, file);
          } else {
            await client.query('BEGIN');
            try {
              await client.query(`SET LOCAL lock_timeout = ${lockTimeoutMs}`);
              await client.query(file.sql);
              await record(client, file);
              await client.query('COMMIT');
            } catch (error) {
              // A failing ROLLBACK (for example a dead connection) must not hide the original error.
              await client.query('ROLLBACK').catch(() => undefined);
              throw error;
            }
          }
        } catch (error) {
          throw new MigrationError(
            `Migration ${file.filename} failed${file.noTransaction ? '' : ' and was rolled back'}: ${describeError(error)}`,
            {
              // 55P03: a statement of the migration waited longer than lock_timeout for a lock.
              reason:
                (error as { code?: unknown }).code === '55P03' ? 'lock_timeout' : 'apply_failed',
              migration: file.filename,
              cause: error,
            },
          );
        }
        applied.push(file.filename);
        options.onApply?.(file);
      }
      return { applied };
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]).catch(() => {
        // Connection is closed next, which releases the session lock anyway.
      });
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function record(client: pg.Client, file: MigrationFile): Promise<void> {
  await client.query(
    'INSERT INTO public.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
    [file.version, file.name, file.checksum],
  );
}
