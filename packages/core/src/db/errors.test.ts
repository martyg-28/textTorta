import { describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  DatabaseUnavailableError,
  DomainError,
  RetryableError,
  StatementTimeoutError,
  isConnectionFailure,
  isDomainError,
  isStatementTimeout,
  mapPgError,
} from './errors';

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

const pgError = (code: string, message = 'x'): pg.DatabaseError => {
  const e = new pg.DatabaseError(message, 0, 'error');
  e.code = code;
  return e;
};

describe('ARC-04: mapPgError', () => {
  it('maps 57014 (statement timeout / cancel) to StatementTimeoutError, keeping the cause', () => {
    const cause = pgError('57014', 'canceling statement due to statement timeout');
    const mapped = mapPgError(cause);
    expect(mapped).toBeInstanceOf(StatementTimeoutError);
    expect(isStatementTimeout(mapped)).toBe(true);
    expect((mapped as Error).cause).toBe(cause);
    expect((mapped as Error).message).toBe('database_timeout');
  });

  it.each(['57P01', '57P02', '57P03', '53300', '08000', '08006', '08001'])(
    'maps SQLSTATE %s to DatabaseUnavailableError',
    (code) => {
      expect(mapPgError(pgError(code))).toBeInstanceOf(DatabaseUnavailableError);
    },
  );

  it.each([
    ['ECONNRESET', 'read ECONNRESET'],
    ['ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:5432'],
    ['EPIPE', 'write EPIPE'],
    ['ETIMEDOUT', 'connect ETIMEDOUT'],
    [undefined, 'Connection terminated unexpectedly'],
    [undefined, 'Connection terminated due to connection timeout'],
    [undefined, 'Client has encountered a connection error and is not queryable'],
  ])('maps the socket-level failure %s / %s to DatabaseUnavailableError', (code, message) => {
    const e = Object.assign(new Error(message), code === undefined ? {} : { code });
    expect(isConnectionFailure(e)).toBe(true);
    expect(mapPgError(e)).toBeInstanceOf(DatabaseUnavailableError);
  });

  it('leaves other errors alone, and the existing mappings keep working', () => {
    const plain = new Error('boom');
    expect(mapPgError(plain)).toBe(plain);
    const other = pgError('23503');
    expect(mapPgError(other)).toBe(other);
    expect(mapPgError(pgError('55P03'))).toBeInstanceOf(RetryableError);
    expect(mapPgError('text')).toBe('text');
    expect(isConnectionFailure(pgError('42P01', 'relation does not exist'))).toBe(false);
  });
});
