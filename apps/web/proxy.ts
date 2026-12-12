import { NextResponse, type NextRequest } from 'next/server';
import { securityHeaders } from '@texttorta/core/auth';

const isApiPath = (pathname: string): boolean =>
  pathname === '/api' || pathname.startsWith('/api/');

/**
 * Security headers on every dynamic response (pages and API), with a fresh CSP nonce per request. Next.js
 * reads the nonce from the request's Content-Security-Policy header and puts it on its own scripts.
 */
export function proxy(request: NextRequest): NextResponse {
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const production = process.env.NODE_ENV === 'production' || process.env.TT_ENV === 'production';
  const headers = securityHeaders({ production, nonce });
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', headers['Content-Security-Policy'] as string);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
  if (isApiPath(request.nextUrl.pathname)) response.headers.set('Cache-Control', 'no-store');
  return response;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
