import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import pg from 'pg';

/** Constant key for pg_advisory_lock; serialises concurrent migration runs on one database. */
const ADVISORY_LOCK_KEY = 7_409_113_002;

const FILE_RE = /^(\d{4})_([a-z0-9][a-z0-9_]*)\.sql$/;

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

export interface MigrationFile {
  version: number;
  name: string;
  filename: string;
  checksum: string;
  sql: string;
}

export interface MigrateResult {
  /** Filenames applied by this run, in order. Empty when nothing was pending. */
  applied: string[];
}

export interface MigrateOptions {
  databaseUrl: string;
  /** Directory holding NNNN_name.sql files. Defaults to the repository's db/migrations. */
  dir?: string;
  onApply?: (migration: MigrationFile) => void;
}

export function defaultMigrationsDir(): string {
  return fileURLToPath(new URL('../../../../db/migrations', import.meta.url));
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
      throw new MigrationError(`Invalid migration filename "${filename}": expected NNNN_name.sql`);
    }
    const sql = await readFile(path.join(dir, filename), 'utf8');
    files.push({
      version: Number(match[1]),
      name: match[2] as string,
      filename,
      checksum: checksumOf(sql),
      sql,
    });
  }
  files.sort((a, b) => a.version - b.version);
  for (let i = 1; i < files.length; i++) {
    const prev = files[i - 1] as MigrationFile;
    const cur = files[i] as MigrationFile;
    if (prev.version === cur.version) {
      throw new MigrationError(
        `Duplicate migration version ${cur.version}: ${prev.filename} and ${cur.filename}`,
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

/**
 * Apply pending migrations in numeric order, each in its own transaction. A session-level advisory
 * lock makes concurrent runs safe: the second run waits, then finds nothing pending.
 * An applied migration whose file changed, or went missing, aborts the run before anything is applied.
 */
export async function migrate(options: MigrateOptions): Promise<MigrateResult> {
  const dir = options.dir ?? defaultMigrationsDir();
  const files = await loadMigrationFiles(dir);
  const client = new pg.Client({ connectionString: options.databaseUrl });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_KEY]);
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version     integer     PRIMARY KEY,
          name        text        NOT NULL,
          checksum    text        NOT NULL,
          applied_at  timestamptz NOT NULL DEFAULT now()
        )`);
      const { rows } = await client.query<AppliedRow>(
        'SELECT version, name, checksum FROM schema_migrations ORDER BY version',
      );
      const byVersion = new Map(files.map((f) => [f.version, f]));
      for (const row of rows) {
        const file = byVersion.get(row.version);
        if (!file) {
          throw new MigrationError(
            `Migration ${String(row.version).padStart(4, '0')}_${row.name} is applied but its file is missing`,
          );
        }
        if (file.checksum !== row.checksum) {
          throw new MigrationError(
            `Checksum mismatch for applied migration ${file.filename}: ` +
              `recorded ${row.checksum}, file is ${file.checksum}. Applied migrations must not be edited; add a new one.`,
          );
        }
      }
      const appliedVersions = new Set(rows.map((r) => r.version));
      const applied: string[] = [];
      for (const file of files) {
        if (appliedVersions.has(file.version)) continue;
        await client.query('BEGIN');
        try {
          await client.query(file.sql);
          await client.query(
            'INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
            [file.version, file.name, file.checksum],
          );
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw new MigrationError(
            `Migration ${file.filename} failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`,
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
    await client.end();
  }
}
