import { describe, expect, it } from 'vitest';
import { csvSafeCell, hasNoBidiControls, hasNoHiddenCharacters, isCleanText } from './text';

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

describe('H6: hasNoBidiControls', () => {
  it.each(['Acme Torta', 'שלום עולם', 'مرحبا', 'a\u200Fb', '日本語'])('accepts %j', (value) => {
    expect(hasNoBidiControls(value)).toBe(true);
  });

  it.each([
    ...Array.from({ length: 5 }, (_, i) => 0x202a + i),
    ...Array.from({ length: 4 }, (_, i) => 0x2066 + i),
  ])('rejects U+%s', (codePoint) => {
    expect(hasNoBidiControls(`ab${String.fromCodePoint(codePoint)}cd`)).toBe(false);
  });
});

describe('K4: hasNoHiddenCharacters', () => {
  it.each(['Acme Torta', 'José Álvarez', 'שלום', '日本語', 'Straße \u{1F370}', 'a b'])(
    'accepts %j',
    (value) => {
      expect(hasNoHiddenCharacters(value)).toBe(true);
    },
  );

  const refused: [string, number][] = [
    ['NUL', 0x0],
    ['a C0 control (BEL)', 0x7],
    ['a tab', 0x9],
    ['a line feed', 0xa],
    ['a carriage return', 0xd],
    ['the last C0 control', 0x1f],
    ['DEL', 0x7f],
    ['the first C1 control', 0x80],
    ['NEL', 0x85],
    ['the last C1 control', 0x9f],
    ['a zero-width space', 0x200b],
    ['a zero-width non-joiner', 0x200c],
    ['a zero-width joiner', 0x200d],
    ['a word joiner', 0x2060],
    ['a byte order mark', 0xfeff],
    ['a line separator', 0x2028],
    ['a paragraph separator', 0x2029],
    ['the first noncharacter of the FDD0 block', 0xfdd0],
    ['the last noncharacter of the FDD0 block', 0xfdef],
    ['U+FFFE', 0xfffe],
    ['U+FFFF', 0xffff],
    ['U+1FFFE', 0x1fffe],
    ['U+10FFFF', 0x10ffff],
  ];
  it.each(refused)('refuses %s', (_, codePoint) => {
    expect(hasNoHiddenCharacters(`ab${String.fromCodePoint(codePoint)}cd`)).toBe(false);
  });
});

describe('K4: csvSafeCell', () => {
  it('leaves ordinary values alone and writes absent ones as an empty cell', () => {
    expect(csvSafeCell('Ada Lovelace')).toBe('Ada Lovelace');
    expect(csvSafeCell('')).toBe('');
    expect(csvSafeCell(null)).toBe('');
    expect(csvSafeCell(undefined)).toBe('');
    expect(csvSafeCell('a=b')).toBe('a=b');
  });

  it.each(['=', '+', '-', '@', '\t', '\r'])('neutralises a value that starts with %j', (start) => {
    const cell = csvSafeCell(`${start}SUM(A1:A9)`);
    expect(cell.replace(/^"/, '').startsWith("'")).toBe(true);
  });

  it('neutralises the classic payloads', () => {
    expect(csvSafeCell('=HYPERLINK("http://x.test","click")')).toBe(
      '"\'=HYPERLINK(""http://x.test"",""click"")"',
    );
    expect(csvSafeCell('@SUM(1+1)')).toBe("'@SUM(1+1)");
    expect(csvSafeCell('+14155550123')).toBe("'+14155550123");
    expect(csvSafeCell('-2+3')).toBe("'-2+3");
    expect(csvSafeCell('\t=1+1')).toBe("'\t=1+1");
  });

  it('quotes per RFC 4180 when it has to', () => {
    expect(csvSafeCell('Smith, Ann')).toBe('"Smith, Ann"');
    expect(csvSafeCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvSafeCell('a\nb')).toBe('"a\nb"');
    expect(csvSafeCell('=a,b')).toBe('"\'=a,b"');
  });
});
