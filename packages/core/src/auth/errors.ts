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
