import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * DEVELOPMENT_STATUS.md proves each capability by citing a test by name. A citation must be the complete name
 * as it appears in the test source (no "T1: ..." prefix, no ellipsis, no paraphrase), so that a search for it
 * finds exactly the test, AND it must be in the file the row cites it against: a real test name placed next to
 * the wrong file fails. A name is double-quoted, or backticked when it reads like a sentence (four words or
 * more, no code characters) or is itself a test name somewhere in the repository.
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

export interface Citation {
  name: string;
  /** The files the row cites it against: the last file mentioned before it in the row (or the previous row's). */
  files: string[];
}

const FILE_RE = /[\w./-]+\.(?:test|spec)\.tsx?/g;
const SAME_FILE = 'same file';

const looksLikeName = (span: string): boolean =>
  span.split(/\s+/).length >= 4 && !/[(){}[\]=\\/<>|;$]/.test(span) && /^[\p{L}\d]/u.test(span);

/**
 * The names cited in the table rows of `status`, each with the file it is cited against. `known` is the set of
 * test names that exist anywhere (decides whether a short backticked span is a citation).
 */
export function citations(status: string, known: ReadonlySet<string> = new Set()): Citation[] {
  const found: Citation[] = [];
  let previous: string[] = [];
  for (const row of status.split('\n')) {
    if (!row.startsWith('|')) continue;
    const mentions: { at: number; files: string[] }[] = [];
    for (const m of row.matchAll(FILE_RE)) mentions.push({ at: m.index, files: [m[0]] });
    const same = row.indexOf(SAME_FILE);
    if (same >= 0) mentions.push({ at: same, files: previous });
    if (mentions.length === 0) continue;
    mentions.sort((a, b) => a.at - b.at);
    const spans: { at: number; name: string }[] = [];
    for (const m of row.matchAll(/"([^"\n{}]{4,})"/g))
      spans.push({ at: m.index, name: m[1] as string });
    for (const m of row.matchAll(/`([^`\n{}]{4,})`/g)) {
      const name = m[1] as string;
      if (FILE_RE.test(name)) {
        FILE_RE.lastIndex = 0;
        continue;
      }
      FILE_RE.lastIndex = 0;
      const words = name.split(/\s+/).length;
      if ((known.has(name) && words >= 3) || looksLikeName(name)) spans.push({ at: m.index, name });
    }
    spans.sort((a, b) => a.at - b.at);
    for (const span of spans) {
      // Text before the row's first file mention (a capability name in the first column) cites nothing.
      const before = mentions.filter((x) => x.at < span.at).at(-1);
      if (before !== undefined) found.push({ name: span.name, files: before.files });
    }
    previous = mentions.at(-1)?.files ?? previous;
  }
  return found;
}

/** Problems with the citations of `status` against `files` (repository-relative path to source text). */
export function checkCitations(status: string, files: ReadonlyMap<string, string>): string[] {
  const known = new Set<string>();
  for (const text of files.values()) {
    for (const m of text.matchAll(/(["'`])((?:(?!\1)[^\n\\]|\\.){4,})\1/g))
      known.add(m[2] as string);
  }
  const problems: string[] = [];
  for (const { name, files: cited } of citations(status, known)) {
    if (/\.\.\.\s*$|: \.\.\./.test(name)) {
      problems.push(`elided: ${name}`);
      continue;
    }
    const candidates = [...files.keys()].filter((f) =>
      cited.some((c) => f === c || f.endsWith(`/${c}`)),
    );
    if (candidates.length === 0) {
      problems.push(`cited file not found (${cited.join(', ') || 'none'}): ${name}`);
      continue;
    }
    const inFile = candidates.some((f) =>
      ['"', "'", '`'].some((q) => (files.get(f) as string).includes(`${q}${name}${q}`)),
    );
    if (!inFile) {
      const elsewhere = [...files.entries()].some(([, text]) =>
        ['"', "'", '`'].some((q) => text.includes(`${q}${name}${q}`)),
      );
      problems.push(
        elsewhere
          ? `cited against the wrong file (${cited.join(', ')}): ${name}`
          : `not found verbatim: ${name}`,
      );
    }
  }
  return problems;
}

async function repositorySources(): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const dir of ['packages', 'apps', 'e2e']) {
    for await (const file of sources(path.join(root, dir))) {
      files.set(path.relative(root, file), await readFile(file, 'utf8'));
    }
  }
  return files;
}

describe('H6: DEVELOPMENT_STATUS.md cites complete, existing test names', () => {
  it('finds the citations (the detector is not vacuous)', async () => {
    const status = await readFile(path.join(root, 'DEVELOPMENT_STATUS.md'), 'utf8');
    expect(citations(status).length).toBeGreaterThan(20);
    expect(
      citations('| x | y | `a.test.ts`, "T1: ..." and "a made up name" |').map((c) => c.name),
    ).toEqual(['T1: ...', 'a made up name']);
  });

  it('attributes each name to the file mentioned before it, "same file" to the previous row, and reads backticks', () => {
    const rows = [
      '| a | Implemented | `one.test.ts`: "first name here", `a long backticked test name`, then `two.test.ts`: "second one" |',
      '| b | Implemented | same file: "third name" and `npm run lint` and `short known name` |',
    ].join('\n');
    expect(citations(rows, new Set(['short known name']))).toEqual([
      { name: 'first name here', files: ['one.test.ts'] },
      { name: 'a long backticked test name', files: ['one.test.ts'] },
      { name: 'second one', files: ['two.test.ts'] },
      { name: 'third name', files: ['two.test.ts'] },
      { name: 'short known name', files: ['two.test.ts'] },
    ]);
  });

  it('fails a real test name cited against the wrong file, an elided name and a made-up name', () => {
    const files = new Map([
      [
        'pkg/one.test.ts',
        "it('the first real test', () => {});\nit(`a backticked real test name`, () => {});",
      ],
      ['pkg/two.test.ts', "it('the second real test', () => {});"],
    ]);
    const ok = '| x | y | `one.test.ts`: "the first real test", `a backticked real test name` |';
    expect(checkCitations(ok, files)).toEqual([]);
    const wrong = '| x | y | `one.test.ts`: "the second real test" |';
    expect(checkCitations(wrong, files)).toEqual([
      'cited against the wrong file (one.test.ts): the second real test',
    ]);
    const wrongBacktick = '| x | y | `two.test.ts`: `a backticked real test name` |';
    expect(checkCitations(wrongBacktick, files)).toEqual([
      'cited against the wrong file (two.test.ts): a backticked real test name',
    ]);
    expect(checkCitations('| x | y | `one.test.ts`: "T1: ..." |', files)).toEqual([
      'elided: T1: ...',
    ]);
    expect(checkCitations('| x | y | `one.test.ts`: "made up name" |', files)).toEqual([
      'not found verbatim: made up name',
    ]);
    expect(checkCitations('| x | y | `three.test.ts`: "the first real test" |', files)).toEqual([
      'cited file not found (three.test.ts): the first real test',
    ]);
  });

  it('every cited name exists verbatim in the file its row cites it against, and none is elided', async () => {
    const status = await readFile(path.join(root, 'DEVELOPMENT_STATUS.md'), 'utf8');
    expect(checkCitations(status, await repositorySources())).toEqual([]);
  });
});
