/**
 * Phone numbers: the one place a human-typed US or Canadian (NANP) number becomes E.164. Every caller
 * (the contacts service, search, later the CSV import) goes through `normalizePhone`; the database only
 * validates the result (`CHECK (phone_e164 ~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$')`), it never parses formats.
 */

/** Why a phone number was refused. Stable: shown to people and asserted by tests. */
export const PHONE_REJECTIONS = [
  'empty',
  'extension',
  'invalid_characters',
  'invalid_format',
  'wrong_length',
  'not_nanp',
  'invalid_area_code',
  'invalid_exchange',
] as const;
export type PhoneRejection = (typeof PHONE_REJECTIONS)[number];

export type PhoneResult = { ok: true; e164: string } | { ok: false; reason: PhoneRejection };

/** A sentence for a person, one per rejection. */
export const PHONE_REJECTION_MESSAGES: Readonly<Record<PhoneRejection, string>> = {
  empty: 'Enter a phone number.',
  extension: 'Phone numbers with an extension are not supported.',
  invalid_characters:
    'A phone number may contain only digits, spaces, dots, dashes, parentheses and a leading plus.',
  invalid_format: 'That does not look like a US phone number, for example (415) 555-0123.',
  wrong_length: 'A US phone number has 10 digits, optionally after a leading 1 or +1.',
  not_nanp: 'Only US and Canadian (+1) phone numbers are supported.',
  invalid_area_code: 'The area code is not valid.',
  invalid_exchange: 'The exchange (the first three digits after the area code) is not valid.',
};

const EXTENSION_RE = /[x#;,]|ext/i;
const ALLOWED_RE = /^[0-9\s().+-]+$/;
// Optional "1" or "+1" country code, then area code (bare or in parentheses), exchange and line number
// separated by nothing, spaces, dots or dashes.
const STRUCTURE_RE = /^(?:\+?1[\s.-]*)?(?:\(\d{3}\)|\d{3})[\s.-]*\d{3}[\s.-]*\d{4}$/;

const isN11 = (code: string): boolean => code.slice(1) === '11';

/**
 * Normalise a US or Canadian phone number to E.164 (`+14155550123`), or say why it cannot be. Accepts
 * `(415) 555-0123`, `415-555-0123`, `415.555.0123`, `1 415 555 0123`, `+1 (415) 555-0123` and `+14155550123`.
 * Refuses an extension, numbers outside the +1 plan, and area codes or exchanges that start with 0 or 1 or
 * are N11 service codes. The reserved fictional range 555-01xx is accepted: tests and examples use it.
 * Never throws; the input is not echoed anywhere.
 */
export function normalizePhone(input: string): PhoneResult {
  const value = input.trim();
  if (value === '') return { ok: false, reason: 'empty' };
  if (EXTENSION_RE.test(value)) return { ok: false, reason: 'extension' };
  if (!ALLOWED_RE.test(value)) return { ok: false, reason: 'invalid_characters' };
  const digits = value.replace(/\D/g, '');
  if (value.lastIndexOf('+') > 0) return { ok: false, reason: 'invalid_format' };
  const international = value.startsWith('+');
  if (international && !digits.startsWith('1')) {
    return { ok: false, reason: digits.length === 0 ? 'wrong_length' : 'not_nanp' };
  }
  if (digits.length === 11 && !digits.startsWith('1')) return { ok: false, reason: 'not_nanp' };
  if (international && digits.length !== 11) return { ok: false, reason: 'wrong_length' };
  if (digits.length !== 10 && digits.length !== 11) return { ok: false, reason: 'wrong_length' };
  if (!STRUCTURE_RE.test(value)) return { ok: false, reason: 'invalid_format' };
  const national = digits.slice(-10);
  const area = national.slice(0, 3);
  const exchange = national.slice(3, 6);
  if (/^[01]/.test(area) || isN11(area)) return { ok: false, reason: 'invalid_area_code' };
  if (/^[01]/.test(exchange) || isN11(exchange)) return { ok: false, reason: 'invalid_exchange' };
  return { ok: true, e164: `+1${national}` };
}

/** True for an E.164 string the database accepts (the same expression as the table CHECK). */
export const isE164 = (value: unknown): value is string =>
  typeof value === 'string' && /^\+1[2-9][0-9]{2}[2-9][0-9]{6}$/.test(value);

/** `(415) 555-0123` for a stored `+14155550123`; any other string is returned unchanged. */
export function formatPhone(e164: string): string {
  const m = /^\+1([2-9]\d{2})([2-9]\d{2})(\d{4})$/.exec(e164);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : e164;
}

/** Does `input` look like something typed into a phone-number search box (digits and phone punctuation)? */
export const looksLikePhoneQuery = (input: string): boolean =>
  /^[0-9\s().+-]+$/.test(input) && /\d/.test(input);

/**
 * The E.164 prefix a phone search for `input` should match: digits only, with a leading `+1` (a typed
 * leading `1` or `+1` is the country code, because no area code starts with 1). `4155` becomes `+14155`.
 * Null when `input` is not phone-like. A prefix such as `+10` matches nothing, which is correct.
 */
export function phonePrefix(input: string): string | null {
  const value = input.trim();
  if (!looksLikePhoneQuery(value)) return null;
  let digits = value.replace(/\D/g, '');
  if (digits.startsWith('1')) digits = digits.slice(1);
  return `+1${digits}`;
}
