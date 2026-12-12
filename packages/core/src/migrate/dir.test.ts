import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveMigrationsDir } from './index';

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
