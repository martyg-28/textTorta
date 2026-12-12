/** Why a request path cannot be served: its encoding is broken. */
export type PathProblem =
  'malformed_percent_encoding' | 'nul_in_segment' | 'lone_surrogate_in_segment';

/**
 * Whether every segment of `pathname` (as it arrives, still percent-encoded) decodes with
 * `decodeURIComponent` the way Next.js decodes dynamic route parameters, and decodes to something that can be
 * handled: no NUL character and no lone surrogate. Returns the first problem found, or null.
 *
 * Next.js decodes the parameters of dynamic routes while it routes the request. A path it cannot decode
 * (`/api/agencies/%zz`, or bytes that are not UTF-8 such as `%ED%A0%80`) made it throw a DecodeError that its
 * router answers with a bare 500 text/plain page, after the proxy had run but with the proxy's headers thrown
 * away. The proxy therefore refuses such paths itself, before routing.
 */
export function pathProblem(pathname: string): PathProblem | null {
  for (const segment of pathname.split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return 'malformed_percent_encoding';
    }
    if (decoded.includes('\u0000')) return 'nul_in_segment';
    try {
      // encodeURIComponent throws on a lone surrogate, which cannot be encoded as UTF-8.
      encodeURIComponent(decoded);
    } catch {
      return 'lone_surrogate_in_segment';
    }
  }
  return null;
}
