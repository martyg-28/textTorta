/**
 * True when `value` can be stored and processed as text everywhere: it holds no NUL character (PostgreSQL
 * text cannot, and the driver answers with SQLSTATE 22021) and is well-formed UTF-16, that is, every
 * surrogate half is part of a pair (a lone one cannot be encoded as UTF-8). Every string that comes from a
 * person is checked with this before it goes anywhere else.
 */
export function isCleanText(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit === 0) return false;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069]/;

/**
 * True when `value` holds none of the Unicode bidirectional control characters (U+202A to U+202E and U+2066 to
 * U+2069), which can reorder the text around them when it is displayed. Used on names; the database name
 * normaliser strips the same set.
 */
export const hasNoBidiControls = (value: string): boolean => !BIDI_CONTROL_RE.test(value);

const HIDDEN_RE = /[\p{Cc}\u2028\u2029\u200B-\u200D\u2060\uFEFF\p{Noncharacter_Code_Point}]/u;

/**
 * True when `value` holds none of the characters that are invisible or break a single-line field: C0 and C1
 * control characters (so also tab, line feed and carriage return), the line and paragraph separators
 * U+2028 and U+2029, zero-width characters (U+200B to U+200D, U+2060, U+FEFF) and Unicode noncharacters
 * (U+FDD0 to U+FDEF and U+xFFFE, U+xFFFF of every plane). Used by the shared request-string refinement and
 * by the contacts service; the database function `contact_text_has_hidden` is its twin and a test compares
 * the two over every code point. Such a value is refused, not stripped.
 */
export const hasNoHiddenCharacters = (value: string): boolean => !HIDDEN_RE.test(value);

const FORMULA_START_RE = /^[=+\-@\t\r]/;

/**
 * One cell of a future CSV export, safe to open in a spreadsheet. A value that starts with `=`, `+`, `-`,
 * `@`, a tab or a carriage return would be read as a formula by Excel, Sheets and LibreOffice (CSV
 * injection), so it is prefixed with an apostrophe, which makes the cell text. The cell is then quoted per
 * RFC 4180 when it holds a comma, quote, carriage return or line feed. Every exported contact field must go
 * through this (names are free text and may begin with any of those characters). There is no export yet;
 * the helper exists so the export cannot be written without it. The apostrophe is visible in the sheet and
 * is a deliberate, documented trade-off: text exported from a contact is never a formula.
 */
export function csvSafeCell(value: string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '';
  const neutral = FORMULA_START_RE.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(neutral) ? `"${neutral.replaceAll('"', '""')}"` : neutral;
}
