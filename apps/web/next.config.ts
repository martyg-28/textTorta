import path from 'node:path';
import type { NextConfig } from 'next';

const config: NextConfig = {
  output: 'standalone',
  // Monorepo: trace dependencies from the repository root so the standalone build is self-contained.
  outputFileTracingRoot: path.join(import.meta.dirname, '../..'),
  poweredByHeader: false,
  // The application serves no optimised images. Leaving the optimizer on exposes /_next/image to anonymous
  // callers, which fetches internal paths on their behalf and writes their input into the server log (SEC-01).
  images: { unoptimized: true },
  // The workspace packages are TypeScript sources.
  transpilePackages: ['@texttorta/core'],
  serverExternalPackages: ['pg', 'pino'],
  experimental: {
    // Enables forbidden() so a removed member gets a real 403 page.
    authInterrupts: true,
    // Next.js buffers up to 10 MB of every request body for the proxy. The largest body the API accepts is the
    // provider webhook's 256 KiB (lib/body-limit.ts), so cut the framework's own limit to just above that.
    proxyClientMaxBodySize: 320 * 1024,
  },
  async headers() {
    // Everything dynamic gets its headers, including a per-request CSP nonce, from proxy.ts. Static assets
    // skip the proxy, so they get the fixed headers here.
    const fixed = [
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'Referrer-Policy', value: 'no-referrer' },
      { key: 'X-Frame-Options', value: 'DENY' },
      { key: 'Content-Security-Policy', value: "default-src 'none'; frame-ancestors 'none'" },
    ];
    return [
      { source: '/favicon.ico', headers: fixed },
      { source: '/_next/:path*', headers: fixed },
    ];
  },
};

export default config;
