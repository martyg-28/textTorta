import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LOG_FIELD_KEYS } from './fields';

describe('the ESLint allowlist', () => {
  it('lists exactly the keys of LogFields, in the same order', () => {
    const file = new URL('../../../../tools/eslint/log-fields.json', import.meta.url);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([...LOG_FIELD_KEYS]);
  });

  it('has no key that can carry content', () => {
    for (const key of LOG_FIELD_KEYS) {
      expect(key).not.toMatch(
        /^(phone|email|body|text|content|name|first_name|last_name|to|from)$/,
      );
    }
  });
});
