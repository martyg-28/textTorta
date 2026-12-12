import { describe, expect, it } from 'vitest';
import { DomainError, RetryableError, isDomainError } from './errors';

describe('isDomainError', () => {
  it('accepts DomainError and RetryableError', () => {
    expect(isDomainError(new DomainError('forbidden'))).toBe(true);
    expect(isDomainError(new RetryableError('lock_timeout', '55P03'))).toBe(true);
  });

  it('accepts a DomainError created by another copy of the class (a bundler can load this module twice)', () => {
    class OtherDomainError extends Error {
      readonly code = 'last_owner';
      constructor() {
        super('last_owner');
        this.name = 'DomainError';
      }
    }
    expect(new OtherDomainError() instanceof DomainError).toBe(false);
    expect(isDomainError(new OtherDomainError())).toBe(true);
  });

  it('rejects look-alikes and unknown codes', () => {
    expect(isDomainError(new Error('forbidden'))).toBe(false);
    expect(isDomainError({ name: 'DomainError', code: 'forbidden' })).toBe(false);
    const wrongCode = Object.assign(new Error('x'), { name: 'DomainError', code: 'drop_tables' });
    expect(isDomainError(wrongCode)).toBe(false);
    expect(isDomainError(undefined)).toBe(false);
    expect(isDomainError('forbidden')).toBe(false);
  });
});
