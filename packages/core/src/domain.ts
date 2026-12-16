/**
 * Domain rules that more than one layer (the API schemas, the services, the pages, the database checks)
 * holds. Defined here once; every other layer imports them. The database has its own copy of the same rule as
 * a CHECK (`db/migrations/0003`: name 1..200 characters, slug shape, normalize_email), which is the final word,
 * and a test pins this file to it.
 */

/** Longest agency name, in characters. The database CHECK allows 1..200 after normalisation. */
export const AGENCY_NAME_MAX_LENGTH = 200;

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
