/*
 * Best-effort redaction. This is defence in depth, not a guarantee: callers must not log phone
 * numbers or message bodies in the first place.
 */

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const ISO_TIMESTAMP =
  '\\d{4}-\\d{2}-\\d{2}(?:[T ]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:Z|[+-]\\d{2}:?\\d{2})?)?';
// 13-digit epoch milliseconds (2001 to 2033), bare digits only.
const EPOCH_MS = '(?<![\\d+])1\\d{12}(?!\\d)';
// Separators inside a number: space, dot, brackets, hyphen, and the dash-like characters U+2010 to U+2015 and
// U+2212 (minus). Not the slash: it separates dates (2026/12/16), CIDR blocks and path segments, and is not how
// phone numbers are written.
const PHONE = '(?:%2[Bb]|\\+)?\\(?\\d[\\d\\s().\\-\\u2010-\\u2015\\u2212]{5,18}\\d';
// A dotted IPv4 address (octets 0 to 255), with an optional /prefix length (CIDR): 12 digits and dots would
// otherwise read as a phone number.
const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4 = `(?<![\\d.])${OCTET}(?:\\.${OCTET}){3}(?:/(?:3[0-2]|[12]?\\d))?(?![\\d.])`;

// Alternation order matters: values that must pass through are consumed before the phone shape.
const SCAN_RE = new RegExp(
  `(?<uuid>${UUID})|(?<iso>${ISO_TIMESTAMP})|(?<epoch>${EPOCH_MS})|(?<ipv4>${IPV4})|(?<phone>${PHONE})`,
  'g',
);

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
 * What the matcher reads: NFKC, zero-width characters (U+200B to U+200D, U+2060, U+FEFF) removed so they cannot
 * split a number, and every Unicode decimal digit (Arabic-Indic, Devanagari, ...) turned into its ASCII digit.
 */
function canonical(text: string): string {
  return text
    .normalize('NFKC')
    .replace(ZERO_WIDTH, '')
    .replace(/\p{Nd}/gu, (d) => (/^[0-9]$/.test(d) ? d : asciiDigit(d)));
}

/** Mask a phone number to its last 4 digits: "+14155550123" -> "***0123". */
export function maskPhone(value: string): string {
  value = canonical(value);
  if (/^\*{3}\d{4}$/.test(value)) return value; // already masked: keep redaction idempotent
  const digits = value.replace(/\D/g, '');
  if (digits.length <= 4) return '***';
  return `***${digits.slice(-4)}`;
}

/**
 * Replace phone numbers inside free text. A match counts as a phone number when it has a leading
 * "+" (or %2B) and 8 to 15 digits, or 10 to 15 digits. UUIDs, ISO timestamps and epoch
 * milliseconds are left as they are. The text is normalised to Unicode NFKC first, so numbers written with
 * full-width or other compatibility digits are found too (the returned text is the normalised one).
 */
export function redactPhones(text: string): string {
  // NFKC first: full-width digits, circled and superscript digits and the like become the ASCII digits the
  // pattern knows, so a number cannot be hidden from it by its typography (P2-003).
  return canonical(text).replace(SCAN_RE, (match, ...rest: unknown[]) => {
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

const PHONE_KEY_RE =
  /phone|msisdn|e164|mobile|^(to|from)([_-]?number)?$|^(caller|callee|recipient)$/i;
const BODY_KEY_RE = /^(message[_-]?)?(body|text|content)$/i;
const MAX_DEPTH = 8;

function redactError(error: Error, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: error.name,
    message: redactPhones(error.message),
  };
  if (error.stack !== undefined) out.stack = redactPhones(error.stack);
  for (const [k, v] of Object.entries(error)) {
    if (k === 'message' || k === 'stack') continue;
    out[k] = redactValue(v, k, depth + 1);
  }
  if (error.cause !== undefined) out.cause = redactValue(error.cause, 'cause', depth + 1);
  if (error instanceof AggregateError) out.errors = redactValue(error.errors, 'errors', depth + 1);
  return out;
}

function isPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Deep-copy `value` for logging. Strings are scanned for phone numbers; values under phone-named keys
 * (strings and numbers) are masked outright; values under body-like keys (body, text, content, ...)
 * are replaced with "[redacted]" at any depth. Errors become plain objects with redacted message,
 * stack and cause. Dates and other non-plain objects pass through.
 */
export function redactValue(value: unknown, key?: string, depth = 0): unknown {
  if (key !== undefined && BODY_KEY_RE.test(key) && value !== null && value !== undefined) {
    return '[redacted]';
  }
  if (typeof value === 'string') {
    return key !== undefined && PHONE_KEY_RE.test(key) ? maskPhone(value) : redactPhones(value);
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    return key !== undefined && PHONE_KEY_RE.test(key) ? maskPhone(String(value)) : value;
  }
  if (value === null || typeof value !== 'object') return value;
  if (depth > MAX_DEPTH) return '[truncated]';
  if (value instanceof Error) return redactError(value, depth);
  if (Array.isArray(value)) return value.map((v) => redactValue(v, key, depth + 1));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, k, depth + 1);
  return out;
}
