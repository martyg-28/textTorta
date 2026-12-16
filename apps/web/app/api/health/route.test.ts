import { Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';

// The liveness route and its 405 stubs must not need the application (or the database layer behind it): any
// import of lib/app or lib/http (which pulls it in) fails these tests.
vi.mock('../../../lib/app', () => {
  throw new Error('lib/app must not be imported by the health route');
});
vi.mock('../../../lib/http', () => {
  throw new Error('lib/http must not be imported by the health route');
});

vi.mock('@texttorta/core', () => {
  throw new Error('the core index (database layer) must not be imported by the health route');
});

describe('GET /api/health', () => {
  it('returns 200 with {"status":"ok"}', async () => {
    const { GET } = await import('./route');
    const res = GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('H6: is never cached', async () => {
    const { GET } = await import('./route');
    expect(GET().headers.get('cache-control')).toBe('no-store');
  });

  it('a wrong method is a JSON 405 with Allow and a request id, with no application and no database', async () => {
    const written: string[] = [];
    const { useRefusalLogDestination } = await import('../../../lib/methods');
    useRefusalLogDestination(
      new Writable({
        write(chunk: Buffer, _encoding, done) {
          written.push(chunk.toString());
          done();
        },
      }),
    );
    const { PUT, POST, OPTIONS } = await import('./route');
    const res = await PUT(new Request('http://127.0.0.1/api/health', { method: 'PUT' }));
    expect(res.status).toBe(405);
    expect(await res.json()).toMatchObject({ error: { code: 'method_not_allowed' } });
    expect(res.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
    expect(res.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(
      (await POST(new Request('http://127.0.0.1/api/health', { method: 'POST' }))).status,
    ).toBe(405);
    expect(
      (await OPTIONS(new Request('http://127.0.0.1/api/health', { method: 'OPTIONS' }))).status,
    ).toBe(204);
    expect(JSON.parse(written[0] ?? '')).toMatchObject({
      route: '/api/health',
      method: 'PUT',
      status: 405,
    });
    useRefusalLogDestination(undefined);
  });
});
