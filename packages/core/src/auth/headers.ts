export interface SecurityHeaderOptions {
  production: boolean;
  /** A per-response nonce for inline scripts (Next.js bootstrap). Omit for responses that are not HTML. */
  nonce?: string;
}

/**
 * The Content-Security-Policy. Scripts run only with the per-response nonce (and what they load, via
 * 'strict-dynamic'); `unsafe-eval` is added outside production only, because the development server needs it.
 * Inline styles are allowed because React and Next.js emit `style` attributes; scripts are the risk that
 * matters here and are locked down.
 */
export function contentSecurityPolicy(options: SecurityHeaderOptions): string {
  const script = ["'self'"];
  if (options.nonce !== undefined) script.push(`'nonce-${options.nonce}'`, "'strict-dynamic'");
  if (!options.production) script.push("'unsafe-eval'");
  return [
    "default-src 'self'",
    `script-src ${script.join(' ')}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** Security headers for every response. */
export function securityHeaders(options: SecurityHeaderOptions): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Security-Policy': contentSecurityPolicy(options),
    'X-Content-Type-Options': 'nosniff',
    // no-referrer also keeps invite tokens in /invite/<token> out of the Referer sent to other sites.
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  };
  if (options.production) {
    headers['Strict-Transport-Security'] = 'max-age=63072000; includeSubDomains';
  }
  return headers;
}
