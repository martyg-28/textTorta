import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * QA-07 / SEC-07: every GitHub Action is pinned to a full commit SHA (a tag can be moved to other code) with
 * the exact version tag (vX.Y.Z, not a moving major tag) it was resolved from in a trailing comment, and the service image is pinned by digest.
 */
const dir = path.resolve(import.meta.dirname, '../.github/workflows');

async function lines(): Promise<{ file: string; n: number; text: string }[]> {
  const out: { file: string; n: number; text: string }[] = [];
  for (const file of (await readdir(dir)).filter((f) => /\.ya?ml$/.test(f))) {
    (await readFile(path.join(dir, file), 'utf8')).split('\n').forEach((text, i) => {
      out.push({ file, n: i + 1, text });
    });
  }
  return out;
}

describe('workflow pins', () => {
  it('every `uses:` is owner/repo@<40 hex> # v<major.minor.patch>', async () => {
    const uses = (await lines()).filter((l) => /^\s*(-\s+)?uses:/.test(l.text));
    expect(uses.length).toBeGreaterThan(5);
    for (const l of uses) {
      expect(l.text, `${l.file}:${l.n}`).toMatch(
        /uses:\s+[\w.-]+\/[\w./-]+@[0-9a-f]{40}\s+#\s+v\d+\.\d+\.\d+\s*$/,
      );
    }
  });

  it('every service image carries a digest', async () => {
    const images = (await lines()).filter((l) => /^\s*image:/.test(l.text));
    expect(images.length).toBeGreaterThan(0);
    for (const l of images) expect(l.text, `${l.file}:${l.n}`).toMatch(/@sha256:[0-9a-f]{64}/);
  });

  it('dependabot watches npm and github-actions weekly', async () => {
    const text = await readFile(path.resolve(dir, '../dependabot.yml'), 'utf8');
    for (const ecosystem of ['npm', 'github-actions']) {
      expect(text).toContain(`package-ecosystem: ${ecosystem}`);
    }
    expect(text.match(/interval: weekly/g)).toHaveLength(2);
  });
});
