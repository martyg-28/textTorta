import http from 'node:http';
import { expect, test } from '@playwright/test';
import { stackInfo } from './helpers';

interface Raw {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Send `path` exactly as written (no URL normalisation), the way `curl --path-as-is` does. */
function raw(path: string, method = 'GET'): Promise<Raw> {
  const { base } = stackInfo();
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, path, method }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      );
    });
    req.on('error', reject);
    req.end();
  });
}

const AGENCY = '00000000-0000-4000-8000-000000000000';

const API_PATHS = [
  '/api/agencies/%zz',
  '/api/agencies/%ED%A0%80/members',
  `/api/agencies/${AGENCY}/members/%zz`,
  `/api/agencies/${AGENCY}/members/%ED%A0%80`,
  `/api/agencies/${AGENCY}/invites/%zz`,
  `/api/agencies/${AGENCY}/invites/%C0%AF`,
  '/api/agencies/%00',
  '/api/agencies/%',
];
const PAGE_PATHS = ['/invite/%zz', '/invite/%ED%A0%80', '/invite/%', '/team/%zz'];

function expectSecurityHeaders(res: Raw): void {
  expect(res.headers['content-security-policy'], 'CSP').toContain("frame-ancestors 'none'");
  expect(res.headers['x-content-type-options']).toBe('nosniff');
  expect(res.headers['x-frame-options']).toBe('DENY');
  expect(res.headers['referrer-policy']).toBe('no-referrer');
}

test.describe('H1: a path that cannot be decoded is a 400 with the security headers, never a 500', () => {
  for (const path of API_PATHS) {
    test(`GET ${path} is the standard JSON 400`, async () => {
      const res = await raw(path);
      expect(res.status).toBe(400);
      expectSecurityHeaders(res);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(JSON.parse(res.body)).toEqual({
        error: { code: 'invalid_input', message: 'The request is invalid.' },
      });
    });
  }

  for (const path of PAGE_PATHS) {
    test(`GET ${path} is a plain 400 page`, async () => {
      const res = await raw(path);
      expect(res.status).toBe(400);
      expectSecurityHeaders(res);
      expect(res.headers['content-type']).toMatch(/text\/plain/);
      expect(res.body).toBe('Bad Request\n');
    });
  }

  test('every method is refused the same way, before any handler runs', async () => {
    for (const method of ['POST', 'PATCH', 'DELETE', 'PUT', 'OPTIONS']) {
      const res = await raw('/api/agencies/%zz', method);
      expect([method, res.status]).toEqual([method, 400]);
      expectSecurityHeaders(res);
    }
  });

  test('a bad query string alone is not a path problem', async () => {
    const res = await raw('/api/health?x=%zz');
    expect(res.status).toBe(200);
    expectSecurityHeaders(res);
  });
});

test.describe('H1/H6: the generic 404 paths carry the security headers, and /api is never cached', () => {
  for (const path of [
    '/definitely-not-a-page',
    '/api/definitely-not-a-route',
    '/_next/static/nope.js',
  ]) {
    test(`GET ${path} is a 404 with the headers`, async () => {
      const res = await raw(path);
      expect(res.status).toBe(404);
      expectSecurityHeaders(res);
    });
  }

  test('an unknown /api path is the standard JSON 404', async () => {
    const res = await raw('/api/definitely-not-a-route');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(res.body)).toEqual({ error: { code: 'not_found', message: 'Not found.' } });
  });

  for (const path of [
    '/api/health',
    '/api/me',
    '/api/definitely-not-a-route',
    '/api/agencies/%zz',
  ]) {
    test(`GET ${path} is Cache-Control: no-store`, async () => {
      const res = await raw(path);
      expect(res.headers['cache-control']).toBe('no-store');
    });
  }
});
