import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sourceFingerprint as fingerprint, staleBuildProblem } from '../scripts/source-fingerprint';

const quiet = (): void => undefined;
const sourceFingerprint = (dir: string): Promise<string> => fingerprint(dir, quiet);

let root: string;

async function put(rel: string, content: string): Promise<void> {
  await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await writeFile(path.join(root, rel), content);
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'tt-fingerprint-'));
  await put('package.json', '{}');
  await put('package-lock.json', '{}');
  await put('packages/core/package.json', '{}');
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
      ['packages/core/package.json', '{"a":1}'],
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

describe('the build stamp in a git checkout hashes the tracked files only', () => {
  let repo: string;
  const write = async (rel: string, content: string): Promise<void> => {
    await mkdir(path.dirname(path.join(repo, rel)), { recursive: true });
    await writeFile(path.join(repo, rel), content);
  };
  const git = (...args: string[]): void => {
    execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  };

  beforeAll(async () => {
    repo = await mkdtemp(path.join(tmpdir(), 'tt-fingerprint-git-'));
    for (const [rel, content] of [
      ['package.json', '{}'],
      ['package-lock.json', '{}'],
      ['tsconfig.base.json', '{}'],
      ['packages/core/package.json', '{}'],
      ['apps/web/app/page.tsx', 'export default 1;'],
      ['packages/core/src/index.ts', 'export {};'],
      ['db/migrations/0001_a.sql', 'select 1;'],
    ] as const) {
      await write(rel, content);
    }
    git('init', '-q');
    git('add', '-A');
  });

  afterAll(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('counts untracked files that are not ignored (a new source file before git add), and ignores ignored ones', async () => {
    await write('.gitignore', 'scratch-out/\n*.swp\n');
    git('add', '.gitignore');
    const before = await sourceFingerprint(repo);
    await write('apps/web/scratch-out/generated.ts', 'junk');
    await write('packages/core/src/.index.ts.swp', 'junk');
    expect(await sourceFingerprint(repo)).toBe(before);
    await write('apps/web/lib/brand-new.ts', 'export {};');
    const withNew = await sourceFingerprint(repo);
    expect(withNew).not.toBe(before);
    await write('db/migrations/0002_wip.sql', 'select 2;');
    expect(await sourceFingerprint(repo)).not.toBe(withNew);
  });

  it('a file counts the same untracked and after git add', async () => {
    const before = await sourceFingerprint(repo);
    git('add', 'apps/web/lib/brand-new.ts', 'db/migrations/0002_wip.sql');
    expect(await sourceFingerprint(repo)).toBe(before);
  });

  it('changes when a tracked file, packages/core/package.json or the lockfile changes, or a file is added', async () => {
    for (const [rel, content] of [
      ['apps/web/app/page.tsx', 'export default 2;'],
      ['packages/core/package.json', '{"a":1}'],
      ['package-lock.json', '{"b":1}'],
    ] as const) {
      const before = await sourceFingerprint(repo);
      await write(rel, content);
      expect(await sourceFingerprint(repo), rel).not.toBe(before);
    }
    const before = await sourceFingerprint(repo);
    await write('db/migrations/0003_more.sql', 'select 3;');
    expect(await sourceFingerprint(repo)).not.toBe(before);
  });

  it('still skips tests and build output that are tracked', async () => {
    await write('apps/web/lib/z.test.ts', 'test');
    await write('apps/web/.next/trace', 'built');
    git('add', '-f', 'apps/web/lib/z.test.ts', 'apps/web/.next/trace');
    const before = await sourceFingerprint(repo);
    await write('apps/web/lib/z.test.ts', 'test 2');
    await write('apps/web/.next/trace', 'built 2');
    expect(await sourceFingerprint(repo)).toBe(before);
  });
});

describe('the fallback walk says that it is in use', () => {
  it('logs one line when the directory is not a git checkout, none in a checkout', async () => {
    const plain = await mkdtemp(path.join(tmpdir(), 'tt-fingerprint-plain-'));
    try {
      for (const rel of [
        'package.json',
        'package-lock.json',
        'tsconfig.base.json',
        'packages/core/package.json',
      ]) {
        await mkdir(path.dirname(path.join(plain, rel)), { recursive: true });
        await writeFile(path.join(plain, rel), '{}');
      }
      for (const rel of ['apps/web/a.ts', 'packages/core/src/b.ts', 'db/migrations/0001.sql']) {
        await mkdir(path.dirname(path.join(plain, rel)), { recursive: true });
        await writeFile(path.join(plain, rel), 'x');
      }
      const lines: string[] = [];
      await fingerprint(plain, (l) => lines.push(l));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/not a git checkout.*every file/);
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });

  it('logs one line when git fails (a .git that is not a repository)', async () => {
    const broken = await mkdtemp(path.join(tmpdir(), 'tt-fingerprint-broken-'));
    try {
      await mkdir(path.join(broken, '.git'));
      for (const rel of [
        'package.json',
        'package-lock.json',
        'tsconfig.base.json',
        'packages/core/package.json',
        'apps/web/a.ts',
        'packages/core/src/b.ts',
        'db/migrations/0001.sql',
      ]) {
        await mkdir(path.dirname(path.join(broken, rel)), { recursive: true });
        await writeFile(path.join(broken, rel), 'x');
      }
      const lines: string[] = [];
      await fingerprint(broken, (l) => lines.push(l));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/git failed.*every file/);
    } finally {
      await rm(broken, { recursive: true, force: true });
    }
  });
});
