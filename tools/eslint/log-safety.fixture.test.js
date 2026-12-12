import { readFileSync } from 'node:fs';
import { URL, fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';
import plugin from './index.js';
import { allowedLogFields } from './log-safety.js';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

/** Lint a fixture exactly as the repository does: TypeScript parser, the plugin's rule at "error". */
async function lint(name) {
  const eslint = new ESLint({
    overrideConfigFile: true,
    ignore: false,
    overrideConfig: [
      {
        files: ['**/*.ts'],
        languageOptions: { parser: tseslint.parser },
        plugins: { texttorta: plugin },
        rules: { 'texttorta/safe-log-calls': 'error' },
      },
    ],
  });
  const [result] = await eslint.lintFiles([fixture(name)]);
  return result.messages;
}

describe('the fixture files, linted with the repository configuration', () => {
  it('refuses every forbidden call in forbidden.ts', async () => {
    const source = readFileSync(fixture('forbidden.ts'), 'utf8').split('\n');
    const messages = await lint('forbidden.ts');
    const flagged = new Map();
    for (const m of messages) {
      expect(m.ruleId).toBe('texttorta/safe-log-calls');
      expect(m.severity).toBe(2);
      flagged.set(m.line, [...(flagged.get(m.line) ?? []), m.message]);
    }
    // Every line of the function body is a forbidden call and must carry at least one error.
    const start = source.findIndex((l) => l.startsWith('export function forbidden')) + 2;
    const end = source.findLastIndex((l) => l === '}');
    for (let line = start; line <= end; line += 1) {
      expect(flagged.has(line), `line ${line}: ${source[line - 1]}`).toBe(true);
    }
    const all = messages.map((m) => m.message).join('\n');
    expect(all).toContain('must be a string literal');
    expect(all).toContain('template literal with expressions');
    expect(all).toContain('concatenation');
    expect(all).toContain('The key "phone"');
    expect(all).toContain('The key "email"');
    expect(all).toContain('The key "body"');
    expect(all).toContain('spread element');
    expect(all).toContain('Do not pass an Error');
    expect(all).toContain('Log fields must be an object literal');
    expect(all).toContain('Do not alias a logger');
    expect(all).toContain('Do not destructure methods');
    expect(all).toContain('bracket access');
    expect(all).toContain('.call, .apply or .bind');
    expect(all).toContain('Do not store a logger');
    expect(all).toContain('console.dir');
  });

  it('accepts every call in allowed.ts', async () => {
    expect(await lint('allowed.ts')).toEqual([]);
  });

  it('keeps the allowlist free of content keys', () => {
    for (const key of allowedLogFields) {
      expect(key).not.toMatch(
        /^(phone|email|body|text|content|name|first_name|last_name|to|from|message)$/,
      );
    }
  });
});
