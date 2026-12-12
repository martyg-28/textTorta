// Phone-number-shaped text: optional +, then digits separated by space . - ( ).
// Not preceded or followed by word characters, so ids and UUIDs are left alone.
const PHONE_RE = /(?<![\w+-])[+(]?\d(?:[\d\s().-]{5,18}\d)(?![\w-])/g;

/** Mask a phone number to its last 4 digits: "+14155550123" -> "***0123". */
export function maskPhone(value: string): string {
  const digits = value.replace(/\D/g, '');
  if (digits.length <= 4) return '***';
  return `***${digits.slice(-4)}`;
}

/**
 * Replace phone numbers inside free text. A match counts as a phone number when it has a leading
 * "+" and 8 to 15 digits, or 10 to 15 digits. That keeps dates and short numbers readable.
 */
export function redactPhones(text: string): string {
  return text.replace(PHONE_RE, (match) => {
    const digitCount = match.replace(/\D/g, '').length;
    const isPhone = match.startsWith('+')
      ? digitCount >= 8 && digitCount <= 15
      : digitCount >= 10 && digitCount <= 15;
    return isPhone ? maskPhone(match) : match;
  });
}

const PHONE_KEY_RE = /phone|msisdn|^to$|^from$|^to_|^from_/i;

/**
 * Deep-copy `value`, masking phone numbers in every string. Values under phone-like keys
 * (phone, to, from, ...) are masked entirely, since they hold a number even if oddly formatted.
 */
export function redactValue(value: unknown, key?: string, depth = 0): unknown {
  if (typeof value === 'string') {
    return key !== undefined && PHONE_KEY_RE.test(key) ? maskPhone(value) : redactPhones(value);
  }
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redactValue(v, key, depth + 1));
  if (value instanceof Error) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, k, depth + 1);
  return out;
}
