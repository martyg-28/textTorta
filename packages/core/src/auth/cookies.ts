export const SESSION_COOKIE = 'tt_session';
export const FLOW_COOKIE = 'tt_oidc_flow';
export const AGENCY_COOKIE = 'tt_agency';

export interface CookieOptions {
  /** Seconds; 0 deletes the cookie. */
  maxAge: number;
  path: string;
  secure: boolean;
  sameSite?: 'Lax' | 'Strict';
}

const COOKIE_NAME_RE = /^[A-Za-z0-9_-]+$/;
const COOKIE_VALUE_RE = /^[A-Za-z0-9._~+/=-]*$/;

/**
 * A Set-Cookie header value. Always HttpOnly; SameSite defaults to Lax (the sign-in callback is a
 * cross-site navigation, so Strict would drop the flow cookie). Refuses names and values that could inject
 * attributes or a second header.
 */
export function serializeCookie(name: string, value: string, options: CookieOptions): string {
  if (!COOKIE_NAME_RE.test(name) || !COOKIE_VALUE_RE.test(value)) {
    throw new TypeError('invalid cookie name or value');
  }
  const parts = [
    `${name}=${value}`,
    `Path=${options.path}`,
    `Max-Age=${Math.max(0, Math.floor(options.maxAge))}`,
    'HttpOnly',
    `SameSite=${options.sameSite ?? 'Lax'}`,
  ];
  if (options.maxAge <= 0) parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

export function clearCookie(name: string, path: string, secure: boolean): string {
  return serializeCookie(name, '', { maxAge: 0, path, secure });
}

/** Parse a Cookie request header. The first occurrence of a name wins. */
export function parseCookies(header: string | null | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (header === null || header === undefined || header.length > 8192) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name !== '' && !out.has(name)) out.set(name, value);
  }
  return out;
}
