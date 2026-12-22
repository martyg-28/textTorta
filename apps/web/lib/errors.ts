import {
  PHONE_REJECTION_MESSAGES,
  RETRYABLE_CODES,
  isAuthError,
  isDatabaseUnavailable,
  isStatementTimeout,
  isDomainError,
  isProviderError,
  type DomainErrorCode,
} from '@texttorta/core';
import { ZodError } from 'zod';

export const ERROR_CODES = [
  'unauthenticated',
  'csrf_rejected',
  'unsupported_media_type',
  'payload_too_large',
  'internal_error',
  'service_unavailable',
  'database_timeout',
  'method_not_allowed',
  'auth_failed',
  'invalid_signature',
  'messaging_not_configured',
  'provider_error',
] as const;
export type HttpErrorCode = DomainErrorCode | (typeof ERROR_CODES)[number];

export interface HttpErrorInfo {
  status: number;
  code: HttpErrorCode;
  message: string;
  /** Seconds for a Retry-After header. */
  retryAfter?: number;
  /** The value of an Allow header (a 405 names the methods the route does support). */
  allow?: string;
}

/** A failure the API raises itself (not a domain rule). */
export class HttpError extends Error {
  readonly info: HttpErrorInfo;

  constructor(info: HttpErrorInfo) {
    super(info.code);
    this.name = 'HttpError';
    this.info = info;
  }
}

export const messagingNotConfigured = (): HttpError =>
  new HttpError({
    status: 503,
    code: 'messaging_not_configured',
    message: 'No messaging provider is configured.',
  });

export const unauthenticated = (): HttpError =>
  new HttpError({ status: 401, code: 'unauthenticated', message: 'Authentication is required.' });

/**
 * Status and fixed, user-safe text for every domain code. Messages are written here, never taken from an
 * error: errors may carry SQL fragments, ids or addresses.
 */
const DOMAIN: Readonly<Record<DomainErrorCode, { status: number; message: string }>> = {
  invalid_input: { status: 400, message: 'The request is invalid.' },
  invalid_email: { status: 400, message: 'Enter a valid email address.' },
  email_not_ascii: {
    status: 400,
    message: 'Email addresses with non-ASCII characters are not supported.',
  },
  invalid_phone: {
    status: 400,
    message: 'Enter a valid US phone number, for example (415) 555-0123.',
  },
  invalid_region: {
    status: 400,
    message: 'Choose a US state or territory by its two-letter code.',
  },
  query_too_short: {
    status: 400,
    message: 'Type at least 2 characters (or 3 digits of a phone number) to search.',
  },
  search_timeout: {
    status: 503,
    message: 'The search took too long. Try a more specific search in a moment.',
  },
  contact_exists: { status: 409, message: 'A contact with this phone number already exists.' },
  reserved_audit_action: { status: 400, message: 'The request is invalid.' },
  forbidden: { status: 403, message: 'You do not have permission to do that.' },
  email_not_verified: {
    status: 403,
    message:
      'Your email address is not verified by your identity provider, so the invitation cannot be accepted.',
  },
  invite_email_mismatch: {
    status: 403,
    message:
      'This invitation was sent to a different email address than the one you are signed in with.',
  },
  not_found: { status: 404, message: 'Not found.' },
  invite_not_found: { status: 404, message: 'This invitation does not exist.' },
  invite_pending_quota: {
    status: 429,
    message:
      'This agency has reached its limit of pending invitations. Revoke an invitation that is no longer needed, or wait for one to be accepted or to expire, then try again.',
  },
  // The text is completed with the wait in describeError, from the seconds the database computed.
  invite_rate_quota: {
    status: 429,
    message: 'You have created too many invitations in the last hour.',
  },
  agency_quota: {
    status: 429,
    message:
      'You have reached the limit on the number of agencies you can create. Use one of your existing agencies instead.',
  },
  last_owner: { status: 409, message: 'An agency must keep at least one owner.' },
  slug_taken: { status: 409, message: 'That agency address is already taken.' },
  already_member: { status: 409, message: 'You are already a member of this agency.' },
  invite_already_accepted: { status: 409, message: 'This invitation has already been used.' },
  invite_revoked: { status: 409, message: 'This invitation was revoked.' },
  invite_expired: { status: 409, message: 'This invitation has expired.' },
  recipient_suppressed: {
    status: 409,
    message: 'This number has opted out or is suppressed. Nothing was sent.',
  },
  number_taken: { status: 409, message: 'That number is not available.' },
  opt_out_protected: {
    status: 409,
    message: 'The recipient opted out. Only they can opt back in, by texting START.',
  },
  token_taken: { status: 409, message: 'The request conflicted with another one. Try again.' },
  serialization_failure: { status: 503, message: 'The service is busy. Try again.' },
  deadlock_detected: { status: 503, message: 'The service is busy. Try again.' },
  lock_timeout: { status: 503, message: 'The service is busy. Try again.' },
};

const RETRYABLE: ReadonlySet<DomainErrorCode> = new Set<DomainErrorCode>(RETRYABLE_CODES);

/** "about 12 minutes" / "less than a minute", rounded up so the person is never told too short a wait. */
function waitText(seconds: number): string {
  if (seconds <= 60) return 'less than a minute';
  const minutes = Math.ceil(seconds / 60);
  return `about ${minutes} minutes`;
}

/** What to tell the client about `error`. Unknown errors are a generic 500: nothing about them is exposed. */
export function describeError(error: unknown): HttpErrorInfo {
  if (error instanceof HttpError) return error.info;
  if (isDomainError(error)) {
    const known = DOMAIN[error.code];
    const info: HttpErrorInfo = { status: known.status, code: error.code, message: known.message };
    if (RETRYABLE.has(error.code)) info.retryAfter = 1;
    if (error.code === 'invalid_phone' && error.reason !== undefined) {
      const reason =
        PHONE_REJECTION_MESSAGES[error.reason as keyof typeof PHONE_REJECTION_MESSAGES];
      if (reason !== undefined) info.message = reason;
    }
    if (error.code === 'invite_rate_quota') {
      const seconds = error.retryAfterSeconds ?? 60;
      info.retryAfter = seconds;
      info.message = `${known.message} Try again in ${waitText(seconds)}.`;
    }
    return info;
  }
  if (isDatabaseUnavailable(error)) {
    return {
      status: 503,
      code: 'service_unavailable',
      message: 'The service is busy. Try again.',
      retryAfter: 1,
    };
  }
  if (isStatementTimeout(error)) {
    // No Retry-After: the same request would very likely run into the same limit.
    return {
      status: 503,
      code: 'database_timeout',
      message: 'The request took too long. Try again later.',
    };
  }
  if (isProviderError(error)) {
    return {
      status: 502,
      code: 'provider_error',
      message: 'The messaging provider did not complete the request.',
    };
  }
  if (error instanceof ZodError) {
    return { status: 400, code: 'invalid_input', message: 'The request is invalid.' };
  }
  if (isAuthError(error)) {
    return error.code === 'provider_unavailable'
      ? {
          status: 503,
          code: 'service_unavailable',
          message: 'The sign-in service is unavailable. Try again.',
          retryAfter: 5,
        }
      : { status: 401, code: 'auth_failed', message: 'Sign-in failed.' };
  }
  return { status: 500, code: 'internal_error', message: 'Something went wrong.' };
}

/** The body every error response has: `{ error: { code, message } }`. */
export function errorBody(info: HttpErrorInfo): { error: { code: string; message: string } } {
  return { error: { code: info.code, message: info.message } };
}

/** The JSON error response for `info`, with Retry-After when the failure is transient. */
export function errorResponse(info: HttpErrorInfo, extra?: HeadersInit): Response {
  const headers = new Headers(extra);
  if (info.retryAfter !== undefined) headers.set('Retry-After', String(info.retryAfter));
  if (info.allow !== undefined) headers.set('Allow', info.allow);
  headers.set('Cache-Control', 'no-store');
  return Response.json(errorBody(info), { status: info.status, headers });
}
