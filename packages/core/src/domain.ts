/**
 * Domain rules that more than one layer (the API schemas, the services, the pages, the database checks)
 * holds. Defined here once; every other layer imports them. The database has its own copy of the same rule as
 * a CHECK (`db/migrations/0003`: name 1..200 characters, slug shape, normalize_email), which is the final word,
 * and a test pins this file to it.
 */

/** Longest agency name, in characters. The database CHECK allows 1..200 after normalisation. */
export const AGENCY_NAME_MAX_LENGTH = 200;

/**
 * The characters PostgreSQL's `[[:space:]]` matches in a UTF-8 database (glibc `iswspace`: the ASCII spaces and
 * controls \t \n \v \f \r, space, and the Unicode separators below, but not the no-break spaces U+00A0,
 * U+2007, U+202F). `normalize_name` trims exactly these; a test pins this list to the database, code point by
 * code point.
 */
const NAME_SPACE =
  '\\t\\n\\v\\f\\r \\u1680\\u2000-\\u2006\\u2008-\\u200a\\u2028\\u2029\\u205f\\u3000';
const NAME_TRIM_RE = new RegExp(`^[${NAME_SPACE}]+|[${NAME_SPACE}]+$`, 'g');
const NAME_BIDI_RE = /[\u202A-\u202E\u2066-\u2069]/g;

/**
 * An agency name as the database stores it (`normalize_name`, migrations 0003 and 0011): bidirectional control
 * characters removed, then surrounding white space trimmed.
 */
export const normalizeAgencyName = (value: string): string =>
  value.replace(NAME_BIDI_RE, '').replace(NAME_TRIM_RE, '');

/**
 * The length the database CHECK measures: characters (Unicode code points, so one emoji is 1, not the 2 that
 * `String.length` reports) of the normalised name.
 */
export const agencyNameLength = (value: string): number =>
  Array.from(normalizeAgencyName(value)).length;

/** True when the normalised name is 1..AGENCY_NAME_MAX_LENGTH characters, the database CHECK. */
export const isAgencyNameLengthOk = (value: string): boolean => {
  const length = agencyNameLength(value);
  return length >= 1 && length <= AGENCY_NAME_MAX_LENGTH;
};

/** Longest agency slug, in characters. */
export const AGENCY_SLUG_MAX_LENGTH = 64;

/** An agency slug: lower-case letters, digits and inner hyphens, 1..64 characters. */
export const AGENCY_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** Longest email address the API accepts as input (the database refuses the normalised form past 254). */
export const EMAIL_INPUT_MAX_LENGTH = 320;

/**
 * An email address as the database stores it: surrounding space, tab, CR and LF removed, then lower-cased
 * (`normalize_email`, migration 0003). Validity is judged by the database; this only produces the same string
 * for the response of a call the database has already accepted.
 */
export function normalizeEmail(value: string): string {
  return value.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '').toLowerCase();
}
