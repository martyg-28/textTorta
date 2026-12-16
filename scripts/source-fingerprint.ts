import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * A hash of everything the production build of apps/web is made from: the web app's sources, the core package's
 * sources, the migrations, and the dependency lock. The build writes it next to its output (see
 * apps/web/scripts/copy-standalone-assets.ts); the end-to-end runner recomputes it and refuses to test a build
 * that was made from different sources (a stale build gives a false red or a false green).
 *
 * Test files are left out: they are not part of the build. In a git checkout the files are the ones git tracks
 * (`git ls-files`), so untracked scratch files, editor leftovers and ignored output cannot change the hash (a
 * new source file counts once it is added); without git every file under the roots is walked. Works on a dirty
 * working tree.
 */

const ROOTS = ['apps/web', 'packages/core/src', 'db/migrations'];
const FILES = [
  'package.json',
  'package-lock.json',
  'tsconfig.base.json',
  'packages/core/package.json',
];
const SKIP_DIRS = new Set(['node_modules', '.next', 'test', 'test-results', 'coverage']);
const SKIP_FILE_RE = /(\.test\.tsx?|\.tsbuildinfo|next-env\.d\.ts)$/;

/** Where the build leaves its stamp, relative to the repository root. */
export const BUILD_STAMP = 'apps/web/.next/texttorta-build.json';

async function* walk(dir: string): AsyncGenerator<string> {
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : 1,
  )) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* walk(full);
    } else if (entry.isFile() && !SKIP_FILE_RE.test(entry.name)) {
      yield full;
    }
  }
}

const isSkipped = (rel: string): boolean => {
  const parts = rel.split('/');
  const name = parts[parts.length - 1] as string;
  return parts.slice(0, -1).some((p) => SKIP_DIRS.has(p)) || SKIP_FILE_RE.test(name);
};

/** The files git tracks under the roots and the named files, or null when `repoRoot` is not a git checkout. */
async function trackedInputs(repoRoot: string): Promise<string[] | null> {
  if (!existsSync(path.join(repoRoot, '.git'))) return null;
  const listed = await new Promise<string | null>((resolve) => {
    execFile(
      'git',
      ['ls-files', '-z', '--', ...ROOTS, ...FILES],
      { cwd: repoRoot, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => resolve(error === null ? stdout : null),
    );
  });
  if (listed === null) return null;
  const files = listed.split('\0').filter((f) => f !== '');
  // A file that is tracked but deleted from the working tree is simply not an input any more.
  return files
    .filter((f) => FILES.includes(f) || !isSkipped(f))
    .filter((f) => existsSync(path.join(repoRoot, f)))
    .sort();
}

/** sha256 over the relative path and the bytes of every input file, in a fixed order. */
export async function sourceFingerprint(repoRoot: string): Promise<string> {
  const hash = createHash('sha256');
  let inputs: string[];
  const tracked = await trackedInputs(repoRoot);
  if (tracked !== null) {
    inputs = tracked.map((f) => path.join(repoRoot, f));
  } else {
    inputs = FILES.map((f) => path.join(repoRoot, f));
    for (const root of ROOTS) {
      for await (const file of walk(path.join(repoRoot, root))) inputs.push(file);
    }
  }
  for (const file of inputs) {
    hash.update(path.relative(repoRoot, file).split(path.sep).join('/'));
    hash.update('\0');
    hash.update(await readFile(file));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/**
 * Why the build on disk cannot be trusted for the current sources, or null when it matches. `stampJson` is the
 * content of BUILD_STAMP, or null when the file is missing.
 */
export function staleBuildProblem(stampJson: string | null, current: string): string | null {
  if (stampJson === null) {
    return 'apps/web has no build stamp: run `npm run build` (the build records what it was made from) before `npm run e2e`.';
  }
  let recorded: unknown;
  try {
    recorded = (JSON.parse(stampJson) as { sourceFingerprint?: unknown }).sourceFingerprint;
  } catch {
    return 'the build stamp of apps/web is unreadable: run `npm run build` again before `npm run e2e`.';
  }
  if (recorded !== current) {
    return 'the build in apps/web/.next is STALE: the sources changed after it was made. Run `npm run build` (or `npm run build --workspace @texttorta/web`) before `npm run e2e`, so the tests run against the code you are testing.';
  }
  return null;
}
