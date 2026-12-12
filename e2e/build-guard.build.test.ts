import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Run with `npm run test:build` AFTER `npm run build` (the CI e2e job does). Unlike the source guard in
 * guard.test.ts, which runs in `npm test`, this one needs build output and FAILS when there is none: a guard
 * that passes because nothing was built proves nothing.
 */
const repoRoot = path.resolve(import.meta.dirname, '..');
const OUT = path.join(repoRoot, 'apps/web/.next');
const STANDALONE = path.join(OUT, 'standalone');

async function* walk(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile()) yield full;
  }
}

const exists = (p: string): Promise<boolean> =>
  stat(p).then(
    () => true,
    () => false,
  );

describe('the production build', () => {
  it('exists (run `npm run build` first)', async () => {
    expect(await exists(path.join(STANDALONE, 'apps/web/server.js')), STANDALONE).toBe(true);
  });

  it('contains no trace of the test identity provider, and the scan is not vacuous', async () => {
    const roots = [STANDALONE, path.join(OUT, 'static')];
    let scanned = 0;
    const hits: string[] = [];
    for (const root of roots) {
      expect(await exists(root), root).toBe(true);
      for await (const file of walk(root)) {
        // The traced node_modules hold third-party code; the provider's own names are what matter.
        scanned += 1;
        const text = await readFile(file, 'utf8').catch(() => '');
        if (/startTestOidcProvider|TT_TEST_OIDC|oidc-provider\.ts/.test(text)) hits.push(file);
      }
    }
    expect(scanned).toBeGreaterThan(20);
    expect(hits).toEqual([]);
  });

  it('contains the application server code (so the scan looked at the right place)', async () => {
    let found = false;
    for await (const file of walk(path.join(STANDALONE, 'apps/web/.next/server'))) {
      if ((await readFile(file, 'utf8').catch(() => '')).includes('refusing to start'))
        found = true;
    }
    expect(found).toBe(true);
  });

  it('contains no identity-provider SDK', async () => {
    const hits: string[] = [];
    for await (const file of walk(STANDALONE)) {
      if (
        !/\.(js|mjs|cjs|json)$/.test(file) ||
        file.includes(`${path.sep}node_modules${path.sep}`)
      ) {
        continue;
      }
      if ((await readFile(file, 'utf8').catch(() => '')).includes('@aws-sdk/')) hits.push(file);
    }
    expect(hits).toEqual([]);
  });
});
