import { describe, expect, it } from 'vitest';
import {
  PHONE_REJECTIONS,
  PHONE_REJECTION_MESSAGES,
  formatPhone,
  isE164,
  looksLikePhoneQuery,
  normalizePhone,
  phonePrefix,
  type PhoneRejection,
} from './index';

const accepted: readonly [string, string][] = [
  ['(415) 555-0123', '+14155550123'],
  ['415-555-0123', '+14155550123'],
  ['415.555.0123', '+14155550123'],
  ['415 555 0123', '+14155550123'],
  ['4155550123', '+14155550123'],
  ['1 415 555 0123', '+14155550123'],
  ['1-415-555-0123', '+14155550123'],
  ['14155550123', '+14155550123'],
  ['+14155550123', '+14155550123'],
  ['+1 415 555 0123', '+14155550123'],
  ['+1 (415) 555-0123', '+14155550123'],
  ['+1.415.555.0123', '+14155550123'],
  ['  (415)555-0123  ', '+14155550123'],
  // The reserved fictional range 555-01xx is allowed: tests and documentation use it.
  ['212-555-0100', '+12125550100'],
  ['(212) 555-0199', '+12125550199'],
  // Exchange 555 and exchanges that merely contain a 1 are fine.
  ['415-212-1212', '+14152121212'],
  ['999-999-9999', '+19999999999'],
];

const rejected: readonly [string, PhoneRejection][] = [
  ['', 'empty'],
  ['   ', 'empty'],
  ['415-555-0123 x12', 'extension'],
  ['415-555-0123 ext. 4', 'extension'],
  ['415-555-0123#4', 'extension'],
  ['415-555-0123;4', 'extension'],
  ['415-555-0123,4', 'extension'],
  ['415-555-01zz', 'invalid_characters'],
  ['call me', 'invalid_characters'],
  ['٤١٥-٥٥٥-٠١٢٣', 'invalid_characters'],
  ['415/555/0123', 'invalid_characters'],
  ['415555012', 'wrong_length'],
  ['415555012345', 'wrong_length'],
  ['+1415555012', 'wrong_length'],
  ['+', 'wrong_length'],
  ['4', 'wrong_length'],
  ['+44 20 7946 0958', 'not_nanp'],
  ['+442079460958', 'not_nanp'],
  ['+52 55 5555 0123', 'not_nanp'],
  ['24155550123', 'not_nanp'],
  ['415+555-0123', 'invalid_format'],
  ['++14155550123', 'invalid_format'],
  ['(415 555-0123', 'invalid_format'],
  ['4(15)5550123', 'invalid_format'],
  ['0415550123', 'invalid_area_code'],
  ['1155550123', 'invalid_area_code'],
  ['(055) 555-0123', 'invalid_area_code'],
  ['911-555-0123', 'invalid_area_code'],
  ['211-555-0123', 'invalid_area_code'],
  ['+1 811 555 0123', 'invalid_area_code'],
  ['415-055-0123', 'invalid_exchange'],
  ['415-155-0123', 'invalid_exchange'],
  ['415-911-0123', 'invalid_exchange'],
  ['415-411-0123', 'invalid_exchange'],
  ['+1 415 011 0123', 'invalid_exchange'],
];

describe('normalizePhone', () => {
  it.each(accepted)('accepts %s as %s', (input, e164) => {
    expect(normalizePhone(input)).toEqual({ ok: true, e164 });
  });

  it.each(rejected)('rejects %j with %s', (input, reason) => {
    expect(normalizePhone(input)).toEqual({ ok: false, reason });
  });

  it('only ever returns what the database CHECK accepts', () => {
    for (const [input] of accepted) {
      const result = normalizePhone(input);
      expect(result.ok && isE164(result.e164), input).toBe(true);
    }
  });

  it('has a message for every rejection and the table above covers every reason', () => {
    expect(Object.keys(PHONE_REJECTION_MESSAGES).sort()).toEqual([...PHONE_REJECTIONS].sort());
    expect(new Set(rejected.map(([, reason]) => reason))).toEqual(new Set(PHONE_REJECTIONS));
  });

  it('is idempotent on its own output', () => {
    const first = normalizePhone('(415) 555-0123');
    expect(first.ok && normalizePhone(first.e164)).toEqual(first);
  });
});

describe('formatPhone and isE164', () => {
  it('formats a stored number and leaves anything else alone', () => {
    expect(formatPhone('+14155550123')).toBe('(415) 555-0123');
    expect(formatPhone('not a phone')).toBe('not a phone');
    expect(formatPhone('+442079460958')).toBe('+442079460958');
  });

  it('isE164 matches the database CHECK expression', () => {
    expect(isE164('+14155550123')).toBe(true);
    for (const bad of [
      '4155550123',
      '+04155550123',
      '+11155550123',
      '+14151550123',
      '+1415555012',
      5,
    ]) {
      expect(isE164(bad), String(bad)).toBe(false);
    }
  });
});

describe('phone search queries', () => {
  it('recognises phone-like input', () => {
    for (const q of ['415', '(415) 55', '+1415', '1-415', '415.555']) {
      expect(looksLikePhoneQuery(q), q).toBe(true);
    }
    for (const q of ['', '()', 'ann', '415a', 'a@b.co', '- -']) {
      expect(looksLikePhoneQuery(q), q).toBe(false);
    }
  });

  it('turns it into an E.164 prefix, treating a leading 1 as the country code', () => {
    expect(phonePrefix('415')).toBe('+1415');
    expect(phonePrefix('(415) 555')).toBe('+1415555');
    expect(phonePrefix('1 415 5')).toBe('+14155');
    expect(phonePrefix('+1415')).toBe('+1415');
    expect(phonePrefix('14155550123')).toBe('+14155550123');
    expect(phonePrefix('1')).toBe('+1');
    expect(phonePrefix('ann')).toBeNull();
  });
});
