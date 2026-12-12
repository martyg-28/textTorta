/**
 * Phone numbers: the one place a human-typed US or Canadian (NANP) number becomes E.164. Every caller
 * (the contacts service, search, later the CSV import) goes through `normalizePhone`; the database only
 * validates the result (`contact_phone_rejection(phone_e164) IS NULL`, generated from the same rules file,
 * see ./rules), it never parses formats.
 *
 * Which numbers are refused: not +1 numbers at all (anything else), area codes and exchanges starting with
 * 0 or 1, N11 service codes, the 555 area code, premium-rate (900, 976), toll-free (800, 833, 844, 855,
 * 866, 877, 888) and non-geographic (5XX personal communication, 700, 710) numbers. Which +1 numbers are US
 * is NOT decided here: Canadian and Caribbean +1 numbers are accepted as contacts, the country is
 * determined by provider lookup in the verification milestone, and non-US numbers will be ineligible for
 * messaging.
 */

import { RULE_REASONS, ruleReason } from './rules';

export { PHONE_RULES, phoneRulesSql } from './rules';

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
  'service_area_code',
  'service_exchange',
  'fictional_area_code',
  'premium_rate',
  'toll_free',
  'non_geographic',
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
  service_area_code: 'That area code is a service code (such as 911), not a phone number.',
  service_exchange: 'That exchange is a service code (such as 911), not a phone number.',
  fictional_area_code: 'The 555 area code is not assigned to real phone lines.',
  premium_rate: 'Premium-rate numbers (900 and 976) cannot be contacts.',
  toll_free: 'Toll-free numbers (800, 833, 844, 855, 866, 877, 888) cannot be contacts.',
  non_geographic:
    'Personal-communication and other non-geographic numbers (5XX, 700, 710) cannot be contacts.',
};

// The rule file and the reasons list must agree: a reason in rules.json that is not here would reach people
// without a message.
for (const reason of RULE_REASONS) {
  if (!(PHONE_REJECTIONS as readonly string[]).includes(reason)) {
    throw new Error(`phone rules: unknown rejection reason ${reason}`);
  }
}

const EXTENSION_RE = /[x#;,]|ext/i;
const ALLOWED_RE = /^[0-9\s().+-]+$/;
// Optional "1" or "+1" country code, then area code (bare or in parentheses), exchange and line number
// separated by nothing, spaces, dots or dashes.
const STRUCTURE_RE = /^(?:\+?1[\s.-]*)?(?:\(\d{3}\)|\d{3})[\s.-]*\d{3}[\s.-]*\d{4}$/;

/**
 * Normalise a US or Canadian phone number to E.164 (`+14155550123`), or say why it cannot be. Accepts
 * `(415) 555-0123`, `415-555-0123`, `415.555.0123`, `1 415 555 0123`, `+1 (415) 555-0123` and `+14155550123`.
 * Refuses an extension, numbers outside the +1 plan, area codes or exchanges that start with 0 or 1, and
 * the structurally non-recipient numbers of rules.json (N11, 555 area code, premium, toll-free,
 * non-geographic), each with its own reason. Exchange 555 (the reserved fictional range 555-01xx that tests
 * and examples use) is accepted. Never throws; the input is not echoed anywhere.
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
  const reason = nationalRejection(area, exchange);
  if (reason !== null) return { ok: false, reason };
  return { ok: true, e164: `+1${national}` };
}

/** Area and exchange rules in the order the database function decides them (see phoneRulesSql). */
function nationalRejection(area: string, exchange: string): PhoneRejection | null {
  if (/^[01]/.test(area)) return 'invalid_area_code';
  if (/^[01]/.test(exchange)) return 'invalid_exchange';
  return (ruleReason('area', area) ?? ruleReason('exchange', exchange)) as PhoneRejection | null;
}

/**
 * Why the database refuses a stored E.164 string, or null when it accepts it: the TypeScript twin of
 * `contact_phone_rejection` (the table CHECK). `invalid_format` when it is not `+1` and ten digits.
 */
export function e164Rejection(value: string): PhoneRejection | null {
  const m = /^\+1([0-9]{3})([0-9]{3})[0-9]{4}$/.exec(value);
  if (m === null) return 'invalid_format';
  return nationalRejection(m[1] as string, m[2] as string);
}

/** True for an E.164 string the database accepts (the same rules as the table CHECK). */
export const isE164 = (value: unknown): value is string =>
  typeof value === 'string' && e164Rejection(value) === null;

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
