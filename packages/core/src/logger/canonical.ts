/* Edge-safe (no Node imports): used by both ./fields and ./redact. */

const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;

/** The ASCII digit for a Unicode decimal digit (\p{Nd}): every such block is a run of ten starting at its zero. */
function asciiDigit(char: string): string {
  let start = char.codePointAt(0) as number;
  const code = start;
  while (start > 0 && /^\p{Nd}$/u.test(String.fromCodePoint(start - 1))) {
    start -= 1;
  }
  return String((code - start) % 10);
}

/**
 * What the phone matcher and masker read: NFKC, zero-width characters (U+200B to U+200D, U+2060, U+FEFF)
 * removed so they cannot split a number, and every Unicode decimal digit (Arabic-Indic, Devanagari, ...)
 * turned into its ASCII digit.
 */
export function canonical(text: string): string {
  return text
    .normalize('NFKC')
    .replace(ZERO_WIDTH, '')
    .replace(/\p{Nd}/gu, (d) => (/^[0-9]$/.test(d) ? d : asciiDigit(d)));
}
