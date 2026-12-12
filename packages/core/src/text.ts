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
