import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

interface Lockfile {
  packages: Record<string, { extraneous?: boolean }>;
}

const root = path.resolve(import.meta.dirname, '..');

describe('H5: package-lock.json', () => {
  it('has no @aws-sdk entries and no packages/providers entry', async () => {
    const text = await readFile(path.join(root, 'package-lock.json'), 'utf8');
    const lock = JSON.parse(text) as Lockfile;
    const keys = Object.keys(lock.packages);
    expect(keys.filter((key) => key.includes('@aws-sdk'))).toEqual([]);
    expect(keys.filter((key) => key === 'packages/providers')).toEqual([]);
    expect(text).not.toContain('@aws-sdk');
    expect(text).not.toContain('packages/providers');
  });

  it('has no extraneous entries', async () => {
    const lock = JSON.parse(
      await readFile(path.join(root, 'package-lock.json'), 'utf8'),
    ) as Lockfile;
    const extraneous = Object.entries(lock.packages)
      .filter(([, entry]) => entry.extraneous === true)
      .map(([key]) => key);
    expect(extraneous).toEqual([]);
  });
});
