/*
 * Phone-number scrubbing of free text, used on every log message (see ./sanitize). A backstop, not the
 * rule: the message is a literal, and the fields are an allowlist with validated values.
 */

import { maskPhone } from './fields';

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const ISO_TIMESTAMP =
  '\\d{4}-\\d{2}-\\d{2}(?:[T ]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:Z|[+-]\\d{2}:?\\d{2})?)?';
// 13-digit epoch milliseconds (2001 to 2033), bare digits only.
const EPOCH_MS = '(?<![\\d+])1\\d{12}(?!\\d)';
const PHONE = '(?:%2[Bb]|\\+)?\\(?\\d[\\d\\s().-]{5,18}\\d';

// Alternation order matters: values that must pass through are consumed before the phone shape.
const SCAN_RE = new RegExp(
  `(?<uuid>${UUID})|(?<iso>${ISO_TIMESTAMP})|(?<epoch>${EPOCH_MS})|(?<phone>${PHONE})`,
  'g',
);

/**
 * Replace phone numbers inside free text. A match counts as a phone number when it has a leading
 * "+" (or %2B) and 8 to 15 digits, or 10 to 15 digits. UUIDs, ISO timestamps and epoch
 * milliseconds are left as they are. The text is normalised to Unicode NFKC first, so numbers written with
 * full-width or other compatibility digits are found too (the returned text is the normalised one).
 */
export function redactPhones(text: string): string {
  // NFKC first: full-width digits, circled and superscript digits and the like become the ASCII digits the
  // pattern knows, so a number cannot be hidden from it by its typography (P2-003).
  return text.normalize('NFKC').replace(SCAN_RE, (match, ...rest: unknown[]) => {
    const groups = rest[rest.length - 1] as Record<string, string | undefined>;
    if (groups.phone === undefined) return match;
    const digitCount = match.replace(/\D/g, '').length - (/^%2[Bb]/.test(match) ? 1 : 0);
    const prefixed = /^(%2[Bb]|\+)/.test(match);
    const isPhone = prefixed
      ? digitCount >= 8 && digitCount <= 15
      : digitCount >= 10 && digitCount <= 15;
    return isPhone ? maskPhone(match.replace(/^%2[Bb]/, '')) : match;
  });
}
