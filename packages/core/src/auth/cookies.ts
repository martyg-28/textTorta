/** The cookie names without a prefix, as used over plain http on localhost. See cookieNames. */
export const SESSION_COOKIE = 'tt_session';
export const FLOW_COOKIE = 'tt_oidc_flow';
export const AGENCY_COOKIE = 'tt_agency';

/** The browser refuses a cookie with this prefix unless it is Secure, has Path=/ and sets no Domain. */
export const HOST_PREFIX = '__Host-';

export interface CookieNames {
  session: string;
  agency: string;
  flow: string;
}

/**
 * The cookie names for this deployment. Secure cookies get the `__Host-` prefix, which makes the browser
 * enforce Secure, Path=/ and host-only on every write, so a sibling subdomain or a plain-http page cannot
 * plant or shadow them. Cookies that are not Secure (http://localhost for development) cannot carry the
 * prefix and keep the plain names.
 */
export function cookieNames(secure: boolean): CookieNames {
  const prefix = secure ? HOST_PREFIX : '';
  return {
    session: `${prefix}${SESSION_COOKIE}`,
    agency: `${prefix}${AGENCY_COOKIE}`,
    flow: `${prefix}${FLOW_COOKIE}`,
  };
}

/**
 * Where the sign-in flow cookie lives: Path=/ when it is `__Host-` prefixed (the prefix requires it),
 * otherwise only under /api/auth.
 */
export const flowCookiePath = (secure: boolean): string => (secure ? '/' : '/api/auth');

/** Every name this application may set, with and without the prefix: a duplicate of any of them is refused. */
export const ALL_COOKIE_NAMES: readonly string[] = [false, true].flatMap((secure) => {
  const names = cookieNames(secure);
  return [names.session, names.agency, names.flow];
});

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
  // A __Host- cookie the browser would refuse (or, worse, that a server wrongly believes is protected).
  if (name.startsWith(HOST_PREFIX) && !(options.secure && options.path === '/')) {
    throw new TypeError('a __Host- cookie must be Secure with Path=/');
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

/**
 * The cookies of one request. A name that appears more than once is ambiguous (a browser sends one per
 * matching Domain and Path, so a planted copy can sit next to the real one): `get` returns nothing for it, so
 * every reader fails closed, and `hasDuplicate` lets a caller refuse the request outright.
 */
export class CookieJar {
  private readonly values = new Map<string, string[]>();

  add(name: string, value: string): void {
    const list = this.values.get(name);
    if (list === undefined) this.values.set(name, [value]);
    else list.push(value);
  }

  /** The value of `name`, or undefined when it is absent OR present more than once. */
  get(name: string): string | undefined {
    const list = this.values.get(name);
    return list?.length === 1 ? list[0] : undefined;
  }

  /** Every value sent for `name`, in order (for sign-out, which must end every session it was shown). */
  all(name: string): readonly string[] {
    return this.values.get(name) ?? [];
  }

  /** True when any of `names` was sent more than once. */
  hasDuplicate(names: readonly string[] = ALL_COOKIE_NAMES): boolean {
    return names.some((name) => (this.values.get(name)?.length ?? 0) > 1);
  }

  get size(): number {
    return this.values.size;
  }
}

/** Parse a Cookie request header. Oversized headers yield an empty jar. */
export function parseCookies(header: string | null | undefined): CookieJar {
  const jar = new CookieJar();
  if (header === null || header === undefined || header.length > 8192) return jar;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name !== '') jar.add(name, value);
  }
  return jar;
}
