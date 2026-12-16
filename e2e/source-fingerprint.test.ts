import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sourceFingerprint, staleBuildProblem } from '../scripts/source-fingerprint';

let root: string;

async function put(rel: string, content: string): Promise<void> {
  await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await writeFile(path.join(root, rel), content);
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'tt-fingerprint-'));
  await put('package.json', '{}');
  await put('package-lock.json', '{}');
  await put('tsconfig.base.json', '{}');
  await put('apps/web/app/page.tsx', 'export default 1;');
  await put('packages/core/src/index.ts', 'export {};');
  await put('db/migrations/0001_a.sql', 'select 1;');
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('P2-005: the build stamp detects a stale build', () => {
  it('is stable for the same sources', async () => {
    expect(await sourceFingerprint(root)).toBe(await sourceFingerprint(root));
  });

  it('changes when a web source, a core source, a migration or the lock changes', async () => {
    const base = await sourceFingerprint(root);
    for (const [rel, content] of [
      ['apps/web/app/page.tsx', 'export default 2;'],
      ['packages/core/src/index.ts', 'export const x = 1;'],
      ['db/migrations/0001_a.sql', 'select 2;'],
      ['package-lock.json', '{"a":1}'],
    ] as const) {
      const before = await sourceFingerprint(root);
      await put(rel, content);
      expect(await sourceFingerprint(root), rel).not.toBe(before);
    }
    expect(await sourceFingerprint(root)).not.toBe(base);
  });

  it('changes when a file is added, and ignores tests, build output and node_modules', async () => {
    const before = await sourceFingerprint(root);
    await put('apps/web/lib/x.test.ts', 'test');
    await put('apps/web/test/y.ts', 'test');
    await put('apps/web/.next/out.js', 'built');
    await put('apps/web/node_modules/m/index.js', 'dep');
    await put('apps/web/next-env.d.ts', 'generated');
    expect(await sourceFingerprint(root)).toBe(before);
    await put('apps/web/lib/new.ts', 'export {};');
    expect(await sourceFingerprint(root)).not.toBe(before);
  });

  it('staleBuildProblem: null for a match, a clear message otherwise', () => {
    const stamp = JSON.stringify({ sourceFingerprint: 'abc' });
    expect(staleBuildProblem(stamp, 'abc')).toBeNull();
    expect(staleBuildProblem(stamp, 'abd')).toMatch(/STALE.*npm run build/);
    expect(staleBuildProblem(null, 'abc')).toMatch(/no build stamp.*npm run build/);
    expect(staleBuildProblem('{not json', 'abc')).toMatch(/unreadable.*npm run build/);
    expect(staleBuildProblem('{}', 'abc')).toMatch(/STALE/);
  });
});
