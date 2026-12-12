/** Stable reasons authentication can fail. Messages are fixed text: they never carry a token or a claim. */
export const AUTH_ERROR_CODES = [
  'invalid_token',
  'invalid_callback',
  'provider_unavailable',
  'provider_misconfigured',
] as const;
export type AuthErrorCode = (typeof AUTH_ERROR_CODES)[number];

export class AuthError extends Error {
  readonly code: AuthErrorCode;

  constructor(code: AuthErrorCode, options?: ErrorOptions) {
    super(code, options);
    this.name = 'AuthError';
    this.code = code;
  }
}

/** True for an AuthError even when created by another copy of this module (see isDomainError). */
export function isAuthError(error: unknown): error is AuthError {
  if (error instanceof AuthError) return true;
  if (!(error instanceof Error) || error.name !== 'AuthError') return false;
  const { code } = error as { code?: unknown };
  return typeof code === 'string' && (AUTH_ERROR_CODES as readonly string[]).includes(code);
}
