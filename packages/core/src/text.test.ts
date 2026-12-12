import { describe, expect, it } from 'vitest';
import { isCleanText } from './text';

describe('G9: isCleanText', () => {
  it.each([
    ['plain ASCII', 'Acme Torta'],
    ['the empty string', ''],
    ['accents and emoji (a valid surrogate pair)', 'Café \u{1F370}'],
    ['a pair at the very end', 'x\u{1F370}'],
  ])('accepts %s', (_, value) => {
    expect(isCleanText(value)).toBe(true);
  });

  it.each([
    ['a NUL at the start', '\u0000abc'],
    ['a NUL in the middle', 'ab\u0000c'],
    ['a NUL at the end', 'abc\u0000'],
    ['a lone high surrogate', 'ab\ud800c'],
    ['a lone low surrogate', 'ab\udc00c'],
    ['a high surrogate at the end', 'abc\ud83c'],
    ['a reversed pair', '\udf70\ud83c'],
    ['a high surrogate followed by another high one', '\ud83c🍰'],
  ])('rejects %s', (_, value) => {
    expect(isCleanText(value)).toBe(false);
  });
});
