import {
  DOMAIN_ERROR_CODES,
  DomainError,
  RetryableError,
  AuthError,
  DatabaseUnavailableError,
  StatementTimeoutError,
} from '@texttorta/core';
import { describe, expect, it } from 'vitest';
import { ZodError, z } from 'zod';
import { HttpError, describeError, errorBody, errorResponse, unauthenticated } from './errors';

describe('error mapping', () => {
  const expected: Record<string, number> = {
    invalid_input: 400,
    invalid_email: 400,
    email_not_ascii: 400,
    invalid_phone: 400,
    invalid_region: 400,
    query_too_short: 400,
    search_timeout: 503,
    reserved_audit_action: 400,
    contact_exists: 409,
    forbidden: 403,
    email_not_verified: 403,
    invite_email_mismatch: 403,
    not_found: 404,
    invite_not_found: 404,
    last_owner: 409,
    slug_taken: 409,
    already_member: 409,
    invite_already_accepted: 409,
    invite_revoked: 409,
    invite_expired: 409,
    token_taken: 409,
    serialization_failure: 503,
    deadlock_detected: 503,
    lock_timeout: 503,
    invite_pending_quota: 429,
    invite_rate_quota: 429,
    agency_quota: 429,
    recipient_suppressed: 409,
    number_taken: 409,
    opt_out_protected: 409,
  };

  it('tells a person why a phone number was refused, from a fixed sentence', () => {
    const info = describeError(new DomainError('invalid_phone', { reason: 'extension' }));
    expect(info).toMatchObject({ status: 400, code: 'invalid_phone' });
    expect(info.message).toBe('Phone numbers with an extension are not supported.');
    expect(describeError(new DomainError('invalid_phone', { reason: 'made up' })).message).toMatch(
      /valid US phone number/,
    );
  });

  it('maps every domain code to a status, a code and a fixed message', () => {
    expect(Object.keys(expected).sort()).toEqual([...DOMAIN_ERROR_CODES].sort());
    for (const code of DOMAIN_ERROR_CODES) {
      const info = describeError(new DomainError(code));
      expect(info.status, code).toBe(expected[code]);
      expect(info.code).toBe(code);
      expect(info.message.length).toBeGreaterThan(5);
    }
  });

  it('gives every user-facing invite failure its own message', () => {
    const codes = [
      'invite_not_found',
      'invite_expired',
      'invite_revoked',
      'invite_already_accepted',
      'invite_email_mismatch',
      'email_not_verified',
      'already_member',
    ] as const;
    expect(new Set(codes.map((c) => describeError(new DomainError(c)).message)).size).toBe(
      codes.length,
    );
  });

  it('H4: the three quotas have different messages, and only the hourly one sets Retry-After', () => {
    const pending = describeError(new DomainError('invite_pending_quota'));
    const rate = describeError(new DomainError('invite_rate_quota', { retryAfterSeconds: 125 }));
    const agency = describeError(new DomainError('agency_quota'));
    expect(new Set([pending.message, rate.message, agency.message]).size).toBe(3);
    expect(pending.retryAfter).toBeUndefined();
    expect(agency.retryAfter).toBeUndefined();
    expect(rate.retryAfter).toBe(125);
    expect(rate.message).toContain('about 3 minutes');
    expect(errorResponse(rate).headers.get('Retry-After')).toBe('125');
    expect(errorResponse(agency).headers.get('Retry-After')).toBeNull();
    expect(agency.message).not.toMatch(/invit|revoke/i);
    expect(
      describeError(new DomainError('invite_rate_quota', { retryAfterSeconds: 30 })).message,
    ).toContain('less than a minute');
  });

  it('marks transient failures 503 with Retry-After, and nothing else', () => {
    for (const code of ['serialization_failure', 'deadlock_detected', 'lock_timeout'] as const) {
      const info = describeError(new RetryableError(code, '40001'));
      expect(info.status).toBe(503);
      expect(info.retryAfter).toBeGreaterThan(0);
      const res = errorResponse(info);
      expect(res.status).toBe(503);
      expect(res.headers.get('Retry-After')).toBe('1');
    }
    expect(
      errorResponse(describeError(new DomainError('forbidden'))).headers.get('Retry-After'),
    ).toBeNull();
  });

  it('maps unauthenticated to 401, validation to 400 and anything else to a bare 500', () => {
    expect(describeError(unauthenticated())).toMatchObject({
      status: 401,
      code: 'unauthenticated',
    });
    const zod = z.object({ a: z.string() }).safeParse({});
    expect(zod.success).toBe(false);
    expect(describeError(zod.error as ZodError)).toMatchObject({
      status: 400,
      code: 'invalid_input',
    });
    expect(describeError(new AuthError('invalid_token'))).toMatchObject({ status: 401 });
    expect(describeError(new AuthError('provider_unavailable'))).toMatchObject({ status: 503 });
    const leaky = new Error('select * from users where email = secret@example.com -- pg detail', {
      cause: new Error('stack'),
    });
    const info = describeError(leaky);
    expect(info).toEqual({ status: 500, code: 'internal_error', message: 'Something went wrong.' });
  });

  it('never copies an error message into the response', () => {
    const e = new DomainError('forbidden', { cause: new Error('secret@example.com') });
    e.message = 'secret@example.com tt_test_abc';
    const res = JSON.stringify(errorBody(describeError(e)));
    expect(res).not.toContain('secret');
    expect(res).not.toContain('tt_test');
  });

  it('error bodies have exactly { error: { code, message } }', async () => {
    const res = errorResponse(
      describeError(new HttpError({ status: 418, code: 'internal_error', message: 'x' })),
    );
    expect(Object.keys((await res.json()) as object)).toEqual(['error']);
    expect(res.status).toBe(418);
    expect(res.headers.get('content-type')).toMatch(/json/);
  });
});

describe('ARC-04: database failures', () => {
  it('a statement timeout is 503 database_timeout with no Retry-After', () => {
    expect(describeError(new StatementTimeoutError())).toEqual({
      status: 503,
      code: 'database_timeout',
      message: 'The request took too long. Try again later.',
    });
  });

  it('a connection failure is 503 service_unavailable with Retry-After', () => {
    expect(describeError(new DatabaseUnavailableError())).toMatchObject({
      status: 503,
      code: 'service_unavailable',
      retryAfter: 1,
    });
  });
});
