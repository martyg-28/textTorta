import { describe, expect, it } from 'vitest';
import {
  AGENCY_NAME_MAX_LENGTH,
  AGENCY_SLUG_MAX_LENGTH,
  AGENCY_SLUG_RE,
  agencyNameLength,
  isAgencyNameLengthOk,
  normalizeAgencyName,
  normalizeEmail,
} from './domain';
import { RETRYABLE_CODES } from './db/errors';
import { ROLES, isRole } from './rbac';

describe('ARC-03: shared domain rules', () => {
  it('the agency name limit is the database limit, 200', () => {
    expect(AGENCY_NAME_MAX_LENGTH).toBe(200);
  });

  it('the slug rule accepts 1..64 characters of [a-z0-9-] without hyphens at the ends', () => {
    expect(AGENCY_SLUG_MAX_LENGTH).toBe(64);
    for (const ok of ['a', 'a1', 'a-b', 'a'.repeat(64), `a${'-'.repeat(62)}a`]) {
      expect(AGENCY_SLUG_RE.test(ok), ok).toBe(true);
    }
    for (const bad of ['', '-a', 'a-', 'A', 'a b', 'a_b', 'a'.repeat(65), 'é', 'a\n']) {
      expect(AGENCY_SLUG_RE.test(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('isRole accepts exactly the three roles', () => {
    for (const role of ROLES) expect(isRole(role)).toBe(true);
    for (const bad of ['', 'Owner', 'root', 'owner ', 5, null, undefined, {}, ['owner']]) {
      expect(isRole(bad), String(bad)).toBe(false);
    }
  });

  it('normalizeEmail trims space, tab, CR, LF and lower-cases', () => {
    expect(normalizeEmail(' \t\r\nJane.Doe@Example.COM \n')).toBe('jane.doe@example.com');
    expect(normalizeEmail('A@b.c')).toBe('a@b.c');
    // Not a general trim: other whitespace is left for the database to refuse.
    expect(normalizeEmail(' a@b.c')).toBe(' a@b.c');
  });

  it('the retryable codes are the three concurrency failures', () => {
    expect([...RETRYABLE_CODES]).toEqual([
      'serialization_failure',
      'deadlock_detected',
      'lock_timeout',
    ]);
  });
});

describe('agency name normalisation and length', () => {
  it('counts code points, not UTF-16 units', () => {
    expect(agencyNameLength('😀')).toBe(1);
    expect(agencyNameLength('😀'.repeat(200))).toBe(200);
    expect(isAgencyNameLengthOk('😀'.repeat(200))).toBe(true);
    expect(isAgencyNameLengthOk('😀'.repeat(201))).toBe(false);
  });

  it('trims what the database trims and keeps what it keeps', () => {
    expect(normalizeAgencyName(' \t\n\u3000Acme\u2003 ')).toBe('Acme');
    expect(normalizeAgencyName('\u00a0Acme\u00a0')).toBe('\u00a0Acme\u00a0'); // no-break space is not trimmed
    expect(normalizeAgencyName('A  c')).toBe('A  c');
    expect(normalizeAgencyName('\u202eAcme\u202c')).toBe('Acme');
  });

  it('refuses empty and white-space-only, accepts padded 200', () => {
    expect(isAgencyNameLengthOk('')).toBe(false);
    expect(isAgencyNameLengthOk(' \t ')).toBe(false);
    expect(isAgencyNameLengthOk(` ${'a'.repeat(200)} `)).toBe(true);
    expect(isAgencyNameLengthOk(` ${'a'.repeat(201)} `)).toBe(false);
  });
});
