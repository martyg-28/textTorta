import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * The test OIDC provider (e2e/support/oidc-provider.ts) can mint tokens for any user. It must never be part
 * of what ships: nothing under apps/ and nothing in the source of packages/core may
 * import it or anything else under e2e/.
 */
const repoRoot = path.resolve(import.meta.dirname, '..');
const SCANNED = ['apps', 'packages/core/src'];
const SOURCE_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']);
const SKIP_DIRS = new Set(['node_modules', '.next', 'dist', 'coverage']);

const SPECIFIER_RES = [
  /\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\bexport\s+\*\s+from\s*['"]([^'"]+)['"]/g,
];

async function* walk(dir: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* walk(full);
    } else if (SOURCE_EXT.has(path.extname(entry.name))) {
      yield full;
    }
  }
}

const NAME_RE = /(^|[\\/])e2e([\\/]|$)|oidc-provider|test-oidc|testing-oidc/i;

export interface Violation {
  file: string;
  specifier: string;
}

/** Every import in `scanned` (relative to `root`) that reaches e2e/ or the test provider. */
export async function findViolations(
  root: string,
  scanned: readonly string[],
): Promise<Violation[]> {
  const found = new Map<string, Violation>();
  for (const rel of scanned) {
    for await (const file of walk(path.join(root, rel))) {
      const text = await readFile(file, 'utf8');
      for (const re of SPECIFIER_RES) {
        for (const match of text.matchAll(re)) {
          const specifier = match[1] as string;
          const resolved = specifier.startsWith('.')
            ? path.relative(root, path.resolve(path.dirname(file), specifier))
            : specifier;
          if (NAME_RE.test(specifier) || NAME_RE.test(resolved)) {
            const violation = { file: path.relative(root, file), specifier };
            found.set(`${violation.file}\0${specifier}`, violation);
          }
        }
      }
    }
  }
  return [...found.values()];
}

const temp: string[] = [];
afterAll(async () => {
  await Promise.all(temp.map((d) => rm(d, { recursive: true, force: true })));
});

describe('the test OIDC provider is never imported by shipped code', () => {
  it('nothing under apps/ or packages/core/src imports e2e/ or the provider', async () => {
    expect(await findViolations(repoRoot, SCANNED)).toEqual([]);
  });

  it('the scanned directories exist and contain source (the scan is not vacuous)', async () => {
    for (const rel of SCANNED) {
      const files: string[] = [];
      for await (const file of walk(path.join(repoRoot, rel))) files.push(file);
      expect(files.length, rel).toBeGreaterThan(0);
    }
  });

  it('G1: nothing imports an identity-provider SDK (inviting never creates provider accounts)', async () => {
    const hits: string[] = [];
    for (const rel of SCANNED) {
      for await (const file of walk(path.join(repoRoot, rel))) {
        if (/@aws-sdk\//.test(await readFile(file, 'utf8')))
          hits.push(path.relative(repoRoot, file));
      }
    }
    expect(hits).toEqual([]);
  });

  it('the scanner detects every way of importing it', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'tt-guard-'));
    temp.push(root);
    await mkdir(path.join(root, 'apps/web/lib'), { recursive: true });
    await mkdir(path.join(root, 'e2e/support'), { recursive: true });
    await writeFile(path.join(root, 'e2e/support/oidc-provider.ts'), 'export {};');
    const bad = {
      'a.ts': "import { x } from '../../../e2e/support/oidc-provider';",
      'b.ts': "export * from '../../../e2e/support/oidc-provider';",
      'c.ts': "const m = await import('../../../e2e/support/oidc-provider');",
      'd.ts': "const m = require('../../../e2e/support/oidc-provider');",
      'e.ts': "import '../../../e2e/support/oidc-provider';",
      'f.ts': "import { x } from '@texttorta/test-oidc-provider';",
      'g.ts': "import { x } from 'e2e/support/oidc-provider';",
    };
    for (const [name, text] of Object.entries(bad)) {
      await writeFile(path.join(root, 'apps/web/lib', name), text);
    }
    await writeFile(path.join(root, 'apps/web/lib/ok.ts'), "import { jwtVerify } from 'jose';");
    const violations = await findViolations(root, ['apps']);
    expect(violations.map((v) => path.basename(v.file)).sort()).toEqual(Object.keys(bad).sort());
    expect(await stat(path.join(root, 'apps'))).toBeDefined();
  });

  it('the production build contains no trace of the provider, when a build exists', async () => {
    const out = path.join(repoRoot, 'apps/web/.next/standalone');
    let exists = true;
    try {
      await stat(out);
    } catch {
      exists = false;
    }
    if (!exists) return;
    const hits: string[] = [];
    for await (const file of walk(out)) {
      if ((await readFile(file, 'utf8')).includes('startTestOidcProvider')) hits.push(file);
    }
    expect(hits).toEqual([]);
  });
});
