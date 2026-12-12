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
] as const;
export type DomainErrorCode = (typeof DOMAIN_ERROR_CODES)[number];

/** An expected, user-attributable failure. Messages never contain emails, tokens or phone numbers. */
export class DomainError extends Error {
  readonly code: DomainErrorCode;

  constructor(code: DomainErrorCode) {
    super(code);
    this.name = 'DomainError';
    this.code = code;
  }
}

const isDomainCode = (value: string): value is DomainErrorCode =>
  (DOMAIN_ERROR_CODES as readonly string[]).includes(value);

/**
 * Translate database failures into DomainError: SQLSTATE TT001/TT002 raised by our functions and
 * triggers, and the unique violation on the agency slug. Anything else is returned unchanged.
 */
export function mapPgError(error: unknown): unknown {
  if (!(error instanceof pg.DatabaseError)) return error;
  if ((error.code === 'TT001' || error.code === 'TT002') && isDomainCode(error.message)) {
    return new DomainError(error.message);
  }
  if (error.code === '23505' && error.constraint === 'agencies_slug_key') {
    return new DomainError('slug_taken');
  }
  return error;
}
