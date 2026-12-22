import pg from 'pg';

/** Stable machine-readable failure codes raised by SQL functions, triggers and the service layer. */
export const DOMAIN_ERROR_CODES = [
  'invalid_input',
  'forbidden',
  'not_found',
  'last_owner',
  'slug_taken',
  'invite_not_found',
  'invite_already_accepted',
  'invite_revoked',
  'invite_expired',
  'invite_email_mismatch',
  'already_member',
  'invalid_email',
  'email_not_ascii',
  'email_not_verified',
  'reserved_audit_action',
  'invite_pending_quota',
  'invite_rate_quota',
  'agency_quota',
  'token_taken',
  'recipient_suppressed',
  'number_taken',
  'opt_out_protected',
  'invalid_phone',
  'invalid_region',
  'query_too_short',
  'search_timeout',
  'contact_exists',
  'serialization_failure',
  'deadlock_detected',
  'lock_timeout',
] as const;
export type DomainErrorCode = (typeof DOMAIN_ERROR_CODES)[number];

/** An expected, user-attributable failure. Messages never contain emails, tokens or phone numbers. */
export class DomainError extends Error {
  readonly code: DomainErrorCode;
  /** For a rate quota: whole seconds until the operation may succeed again (computed by the database). */
  readonly retryAfterSeconds: number | undefined;
  /**
   * For `invalid_phone` raised by the phone normaliser: why (one of PHONE_REJECTIONS). A short fixed word,
   * never part of the input.
   */
  readonly reason: string | undefined;

  constructor(
    code: DomainErrorCode,
    options?: ErrorOptions & { retryAfterSeconds?: number; reason?: string },
  ) {
    super(code, options);
    this.name = 'DomainError';
    this.code = code;
    this.retryAfterSeconds = options?.retryAfterSeconds;
    this.reason = options?.reason;
  }
}

/** The domain codes that mean "the same operation may succeed if run again from the start". */
export const RETRYABLE_CODES = [
  'serialization_failure',
  'deadlock_detected',
  'lock_timeout',
] as const;
export type RetryableCode = (typeof RETRYABLE_CODES)[number];

/**
 * A transient concurrency failure: a serialization failure (SQLSTATE 40001), a deadlock victim (40P01) or
 * a lock timeout (55P03). The transaction was rolled back completely, so running the whole unit of work
 * again is safe; use `withTenantRetry` for that. Never retry just the failed statement.
 */
export class RetryableError extends DomainError {
  readonly retryable = true as const;
  readonly sqlstate: string;

  constructor(code: RetryableCode, sqlstate: string, options?: ErrorOptions) {
    super(code, options);
    this.name = 'RetryableError';
    this.sqlstate = sqlstate;
  }
}

/**
 * The database could not be reached in time: no connection became free within the connection timeout, or
 * the connection could not be made or dropped while being made. Nothing was run, so trying again is safe.
 * The API answers 503 with Retry-After.
 */
export class DatabaseUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super('database_unavailable', options);
    this.name = 'DatabaseUnavailableError';
  }
}

/**
 * A statement ran longer than the statement timeout (SQLSTATE 57014) and the database cancelled it. The
 * transaction was rolled back; running it again will probably hit the same limit, so this is not retried
 * automatically. The API answers 503 `database_timeout` without Retry-After.
 */
export class StatementTimeoutError extends Error {
  constructor(options?: ErrorOptions) {
    super('database_timeout', options);
    this.name = 'StatementTimeoutError';
  }
}

/** True for a StatementTimeoutError even when created by another copy of this module (see isDomainError). */
export const isStatementTimeout = (error: unknown): error is StatementTimeoutError =>
  error instanceof StatementTimeoutError ||
  (error instanceof Error && error.name === 'StatementTimeoutError');

/** SQLSTATEs that mean the server went away or refused the connection: shutdown, no connection slots, class 08. */
const CONNECTION_SQLSTATES = new Set(['57P01', '57P02', '57P03', '53300', '53400']);
/** Operating-system error codes of a socket that could not be made or was dropped. */
const CONNECTION_ERRNOS = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);
const CONNECTION_MESSAGE_RE =
  /connection terminated|client has encountered a connection error|connection error|timeout exceeded when trying to connect|server closed the connection|query read timeout/i;

/**
 * True when `error` says the database connection could not be made or was lost: a socket error, a dropped
 * connection, or a server that is shutting down or full. The API answers 503 with Retry-After (as for
 * DatabaseUnavailableError), which means "try again", not "nothing happened": when the connection was lost while
 * a COMMIT was in flight the outcome is unknown, and the work may have been committed. A caller that retries a
 * write that is not idempotent can therefore do it twice (create-agency has a short de-duplication window for
 * exactly that).
 */
export function isConnectionFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') {
    if (CONNECTION_SQLSTATES.has(code) || code.startsWith('08') || CONNECTION_ERRNOS.has(code)) {
      return true;
    }
  }
  return !(error instanceof pg.DatabaseError) && CONNECTION_MESSAGE_RE.test(error.message);
}

/** True for a DatabaseUnavailableError even when created by another copy of this module (see isDomainError). */
export const isDatabaseUnavailable = (error: unknown): error is DatabaseUnavailableError =>
  error instanceof DatabaseUnavailableError ||
  (error instanceof Error && error.name === 'DatabaseUnavailableError');

/** True for an error `withTenantRetry` retries. */
export const isRetryable = (error: unknown): error is RetryableError =>
  error instanceof RetryableError;

const RETRYABLE_SQLSTATES: Readonly<Record<string, RetryableCode>> = {
  '40001': 'serialization_failure',
  '40P01': 'deadlock_detected',
  '55P03': 'lock_timeout',
};

const isDomainCode = (value: string): value is DomainErrorCode =>
  (DOMAIN_ERROR_CODES as readonly string[]).includes(value);

/**
 * Translate database failures into DomainError: SQLSTATE TT001/TT002 raised by our functions and
 * triggers, the unique violations on the agency slug and the invite token hash, text the database cannot
 * store (22021, 22P05) as invalid_input, and the transient concurrency failures (40001, 40P01, 55P03) as
 * RetryableError, a cancelled statement (57014, the statement timeout) as StatementTimeoutError, and a lost or
 * refused connection (shutdown, no slots, class 08, socket errors) as DatabaseUnavailableError. Anything else is
 * returned unchanged.
 */
export function mapPgError(error: unknown): unknown {
  if (!(error instanceof pg.DatabaseError)) {
    return isConnectionFailure(error) ? new DatabaseUnavailableError({ cause: error }) : error;
  }
  if (error.code === '57014') return new StatementTimeoutError({ cause: error });
  if (isConnectionFailure(error)) return new DatabaseUnavailableError({ cause: error });
  if ((error.code === 'TT001' || error.code === 'TT002') && isDomainCode(error.message)) {
    if (error.message === 'invite_rate_quota') {
      // The database puts the seconds until the oldest counted invite leaves the window in DETAIL.
      const seconds = Number(error.detail);
      return new DomainError(error.message, {
        retryAfterSeconds: Number.isInteger(seconds) && seconds > 0 ? seconds : 1,
      });
    }
    return new DomainError(error.message);
  }
  if (error.code === '23505' && error.constraint === 'agencies_slug_key') {
    return new DomainError('slug_taken');
  }
  if (error.code === '23505' && error.constraint === 'invites_token_hash_key') {
    return new DomainError('token_taken');
  }
  // A contact column CHECK that the functions and the application should have caught first (backstop).
  if (error.code === '23514' && error.constraint === 'contacts_phone_e164_check') {
    return new DomainError('invalid_phone');
  }
  if (error.code === '23514' && error.constraint === 'contacts_region_check') {
    return new DomainError('invalid_region');
  }
  if (error.code === '23514' && error.constraint?.startsWith('contacts_')) {
    return new DomainError('invalid_input');
  }
  // Text the database cannot hold (a NUL, bytes that are not UTF-8, a \u0000 escape in JSON): the caller
  // sent bad input. Normally refused earlier (see isCleanText); this is the backstop.
  if (error.code === '22021' || error.code === '22P05') return new DomainError('invalid_input');
  const retryable = error.code === undefined ? undefined : RETRYABLE_SQLSTATES[error.code];
  if (retryable !== undefined && error.code !== undefined) {
    return new RetryableError(retryable, error.code, { cause: error });
  }
  return error;
}

/**
 * True for a DomainError (or RetryableError) even when it was created by another copy of this module.
 * A bundler can instantiate this package once per layer (Next.js builds server components and route handlers
 * separately and shares the process-wide database through globalThis), so `instanceof` can be false for an
 * error thrown by the same code. Web code must use this guard, never `instanceof DomainError`.
 */
export function isDomainError(error: unknown): error is DomainError {
  if (error instanceof DomainError) return true;
  if (!(error instanceof Error)) return false;
  const { name } = error;
  const { code } = error as { code?: unknown };
  return (
    (name === 'DomainError' || name === 'RetryableError') &&
    typeof code === 'string' &&
    (DOMAIN_ERROR_CODES as readonly string[]).includes(code)
  );
}
