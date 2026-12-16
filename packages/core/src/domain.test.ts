import { describe, expect, it } from 'vitest';
import {
  AGENCY_NAME_MAX_LENGTH,
  AGENCY_SLUG_MAX_LENGTH,
  AGENCY_SLUG_RE,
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
