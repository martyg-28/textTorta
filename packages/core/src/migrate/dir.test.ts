import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveMigrationsDir, splitNoTransactionStatements } from './index';

describe('resolveMigrationsDir', () => {
  it('prefers an explicit argument', () => {
    expect(resolveMigrationsDir('/x/migs', { MIGRATIONS_DIR: '/y' }, '/cwd')).toBe('/x/migs');
  });

  it('falls back to MIGRATIONS_DIR', () => {
    expect(resolveMigrationsDir(undefined, { MIGRATIONS_DIR: '/y' }, '/cwd')).toBe('/y');
  });

  it('falls back to <cwd>/db/migrations, independent of where the code lives', () => {
    expect(resolveMigrationsDir(undefined, {}, '/some/cwd')).toBe(
      path.join('/some/cwd', 'db', 'migrations'),
    );
  });

  it('treats an empty MIGRATIONS_DIR as unset', () => {
    expect(resolveMigrationsDir(undefined, { MIGRATIONS_DIR: '' }, '/c')).toBe(
      path.join('/c', 'db', 'migrations'),
    );
  });
});

describe('splitNoTransactionStatements', () => {
  it('returns the whole file when it has no "-- migrate:statement" line', () => {
    const sql = '-- migrate:no-transaction\nCREATE INDEX CONCURRENTLY i ON t (c);\n';
    expect(splitNoTransactionStatements(sql)).toEqual([sql]);
  });

  it('splits on lines that read exactly "-- migrate:statement" and drops parts that hold only comments', () => {
    const parts = splitNoTransactionStatements(
      '-- migrate:no-transaction\n-- header\n-- migrate:statement\nSELECT 1;\n-- migrate:statement  \n' +
        "SELECT '-- migrate:statement in a string';\n-- migrate:statement\n\n  -- trailing comment\n",
    );
    expect(parts.map((p) => p.trim())).toEqual([
      'SELECT 1;',
      "SELECT '-- migrate:statement in a string';",
    ]);
  });
});
