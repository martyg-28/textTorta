import path from 'node:path';
import type { NextConfig } from 'next';

const config: NextConfig = {
  output: 'standalone',
  // Monorepo: trace dependencies from the repository root so the standalone build is self-contained.
  outputFileTracingRoot: path.join(import.meta.dirname, '../..'),
  poweredByHeader: false,
  // The workspace packages are TypeScript sources.
  transpilePackages: ['@texttorta/core', '@texttorta/providers'],
  serverExternalPackages: ['pg', 'pino'],
  experimental: {
    // Enables forbidden() so a removed member gets a real 403 page.
    authInterrupts: true,
  },
  async headers() {
    // Everything dynamic gets its headers, including a per-request CSP nonce, from proxy.ts. Static assets
    // skip the proxy, so they get the fixed headers here.
    return [
      {
        source: '/_next/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Content-Security-Policy', value: "default-src 'none'; frame-ancestors 'none'" },
        ],
      },
    ];
  },
};

export default config;
