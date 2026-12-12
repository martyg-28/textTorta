/** True when `value` has a control character (U+0000 to U+001F, U+007F) or a backslash. */
function hasControlOrBackslash(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f || c === 0x5c) return true;
  }
  return false;
}

/**
 * A post-sign-in return path that is safe to redirect to: a same-origin relative path. Anything else (an
 * absolute URL, a protocol-relative `//host`, a backslash that browsers treat as a slash, control characters,
 * a missing leading slash, an overlong value) becomes `fallback`.
 */
export function safeReturnPath(value: unknown, fallback = '/'): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return fallback;
  if (!value.startsWith('/') || value.startsWith('//')) return fallback;
  // `/\evil.example` and `/<tab>/evil.example` are read by browsers as `//evil.example`.
  if (hasControlOrBackslash(value)) return fallback;
  let resolved: URL;
  try {
    resolved = new URL(value, 'http://return-path.invalid');
  } catch {
    return fallback;
  }
  if (resolved.origin !== 'http://return-path.invalid') return fallback;
  // The parser normalises `/a/../..`; return the normalised form so what is redirected to is what was checked.
  const normalised = `${resolved.pathname}${resolved.search}${resolved.hash}`;
  return normalised.startsWith('//') ? fallback : normalised;
}
