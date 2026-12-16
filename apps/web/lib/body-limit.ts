/** The default largest request body a JSON API route reads (16 KiB). */
export const DEFAULT_BODY_LIMIT_BYTES = 16 * 1024;
/** Kept for callers that mean "the default"; routes use `bodyLimitFor`. */
export const MAX_BODY_BYTES = DEFAULT_BODY_LIMIT_BYTES;

/**
 * Request body limits by path prefix (the single place that decides them; the proxy and `readJson` both read it).
 * The longest prefix that matches on a path-segment boundary wins; a path with no entry gets
 * `DEFAULT_BODY_LIMIT_BYTES`. Every existing route is a JSON API route and keeps the 16 KiB default.
 *
 * Upload and provider-webhook routes (planned, not built) will register their own entries here and their own
 * raw-body handling (a webhook signature is computed over the raw bytes, an upload streams): `readJson` is for
 * JSON bodies only. Note the proxy layer buffers at most 32 KiB (`proxyClientMaxBodySize`), so a limit above that
 * needs that setting raised for the path as well (see docs/ARCHITECTURE.md, "Request bodies").
 */
export const BODY_LIMITS: Readonly<Record<string, number>> = {
  '/api': DEFAULT_BODY_LIMIT_BYTES,
};

/** The body limit for `pathname`: the longest matching prefix in `limits` (segment boundary), else the default. */
export function bodyLimitFor(
  pathname: string,
  limits: Readonly<Record<string, number>> = BODY_LIMITS,
): number {
  let best: { length: number; limit: number } | undefined;
  for (const [prefix, limit] of Object.entries(limits)) {
    const trimmed = prefix.replace(/\/+$/, '');
    const matches = trimmed === '' || pathname === trimmed || pathname.startsWith(`${trimmed}/`);
    if (matches && (best === undefined || trimmed.length > best.length)) {
      best = { length: trimmed.length, limit };
    }
  }
  return best?.limit ?? DEFAULT_BODY_LIMIT_BYTES;
}

/**
 * True when the request declares, with a plain decimal Content-Length, a body larger than `limit`. Anything
 * else (absent, not a number, within the limit) is false: `readJson` still enforces the limit while reading.
 */
export function declaresOversizeBody(
  contentLength: string | null,
  limit: number = DEFAULT_BODY_LIMIT_BYTES,
): boolean {
  return (
    contentLength !== null && /^\d+$/.test(contentLength.trim()) && Number(contentLength) > limit
  );
}

/**
 * True for a chunked request whose body arrived empty. Next.js buffers at most `proxyClientMaxBodySize` (32 KiB)
 * of a body for the proxy, and when a body is larger it hands the route NO body at all (not the first 32 KiB),
 * with the original Content-Length replaced by 0, or, for a chunked body, no length at all. A declared length can
 * be refused before that happens (see `declaresOversizeBody`); an over-limit chunked body can only be recognised
 * afterwards, by being empty while chunked. A genuinely empty chunked body is not a valid JSON body either, so
 * the route answers 413 for both instead of the misleading 400.
 */
export function isSwallowedChunkedBody(transferEncoding: string | null, text: string): boolean {
  return (
    text === '' && transferEncoding !== null && /(^|,)\s*chunked\s*($|,)/i.test(transferEncoding)
  );
}
