import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * DEVELOPMENT_STATUS.md proves each capability by citing a test by name. A citation must be the complete name
 * as it appears in the test source (no "T1: ..." prefix, no ellipsis, no paraphrase), so that a search for it
 * finds exactly the test.
 */
const root = path.resolve(import.meta.dirname, '..');

async function* sources(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!['node_modules', '.next', 'dist'].includes(entry.name)) yield* sources(full);
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      yield full;
    }
  }
}

/** The double-quoted strings in the table rows of `status` that cite a test file. */
export function citations(status: string): string[] {
  const found: string[] = [];
  for (const row of status.split('\n')) {
    if (!row.startsWith('|') || !(row.includes('.test.ts') || row.includes('same file'))) continue;
    for (const m of row.matchAll(/"([^"\n{}]{4,})"/g)) found.push(m[1] as string);
  }
  return found;
}

describe('H6: DEVELOPMENT_STATUS.md cites complete, existing test names', () => {
  it('finds the citations (the detector is not vacuous)', async () => {
    const status = await readFile(path.join(root, 'DEVELOPMENT_STATUS.md'), 'utf8');
    expect(citations(status).length).toBeGreaterThan(20);
    expect(citations('| x | y | `a.test.ts`, "T1: ..." and "a made up name" |')).toEqual([
      'T1: ...',
      'a made up name',
    ]);
  });

  it('every cited name exists verbatim as a string in the test sources, and none is elided', async () => {
    const status = await readFile(path.join(root, 'DEVELOPMENT_STATUS.md'), 'utf8');
    let corpus = '';
    for (const dir of ['packages', 'apps', 'e2e']) {
      for await (const file of sources(path.join(root, dir)))
        corpus += `${await readFile(file, 'utf8')}\n`;
    }
    const problems: string[] = [];
    for (const name of citations(status)) {
      if (/\.\.\.\s*$|: \.\.\./.test(name)) problems.push(`elided: ${name}`);
      else if (!['"', "'", '`'].some((q) => corpus.includes(`${q}${name}${q}`))) {
        problems.push(`not found verbatim: ${name}`);
      }
    }
    expect(problems).toEqual([]);
  });
});
