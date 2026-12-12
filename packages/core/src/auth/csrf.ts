const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const isSafeMethod = (method: string): boolean => SAFE_METHODS.has(method.toUpperCase());

function originOf(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value === '' || value === 'null') return null;
  try {
    const url = new URL(value);
    return url.origin === 'null' ? null : url.origin;
  } catch {
    return null;
  }
}

/**
 * Cross-site request forgery check for state-changing requests, in addition to SameSite=Lax cookies: the
 * `Origin` header must be the application origin. A browser always sends `Origin` on a cross-origin POST; when
 * it is absent the `Referer` origin is used instead. A request with neither, with `Origin: null`, or with
 * another origin is refused. Safe methods (GET, HEAD, OPTIONS) are not checked: they must not change state.
 */
export function isAllowedOrigin(
  request: { method: string; origin: string | null; referer: string | null },
  appBaseUrl: string,
): boolean {
  if (isSafeMethod(request.method)) return true;
  const expected = originOf(appBaseUrl);
  if (expected === null) return false;
  if (request.origin !== null) return originOf(request.origin) === expected;
  return originOf(request.referer) === expected;
}
