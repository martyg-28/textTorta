import fc from 'fast-check';
import { DomainError } from '@texttorta/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { agencyIdParam, json, readJson, redirectTo } from './http';
import { pathProblem } from './path-check';
import {
  acceptInviteSchema,
  changeRoleSchema,
  createAgencySchema,
  inviteSchema,
  renameAgencySchema,
  selectAgencySchema,
  text,
} from './schemas';
import { generateSlug } from './slug';

const CFG = { seed: 20260101, numRuns: 300 } as const;
const wellFormed = (s: string): boolean => {
  try {
    encodeURIComponent(s);
    return true;
  } catch {
    return false;
  }
};
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

describe('generateSlug (property)', () => {
  it('always matches the database CHECK shape and the 64 character bound, for any string', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 500 }), (name) => {
        const slug = generateSlug(name);
        expect(slug).toMatch(SLUG_RE);
        expect(slug.length).toBeLessThanOrEqual(64);
        expect(slug).toMatch(/-[0-9a-f]{8}$/);
      }),
      { ...CFG, numRuns: 1000 },
    );
  });

  it('never contains a double hyphen produced by the name part and never starts with a hyphen', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), (name) => {
        const slug = generateSlug(name);
        expect(slug.startsWith('-')).toBe(false);
        expect(slug.slice(0, -9)).not.toMatch(/--/);
      }),
      CFG,
    );
  });

  it('boundary: a name that is exactly 40, 41 and 300 slug characters is cut at 40', () => {
    for (const n of [39, 40, 41, 300]) {
      const base = generateSlug('a'.repeat(n)).slice(0, -9);
      expect(base).toBe('a'.repeat(Math.min(n, 40)));
    }
  });

  it('boundary: trailing hyphen produced by the 40-char cut is removed', () => {
    const name = 'a'.repeat(39) + ' ' + 'b'.repeat(10);
    expect(generateSlug(name)).toMatch(new RegExp(`^a{39}-[0-9a-f]{8}$`));
  });

  it('falls back to "agency" for names with no ASCII letters or digits (emoji, CJK, punctuation, empty)', () => {
    for (const n of ['', '日本語', '😀😀', '---', '!!!', '\u0000']) {
      expect(generateSlug(n)).toMatch(/^agency-[0-9a-f]{8}$/);
    }
  });

  it('strips accents: Crème Brûlée -> creme-brulee', () => {
    expect(generateSlug('Crème Brûlée')).toMatch(/^creme-brulee-[0-9a-f]{8}$/);
  });

  it('suffix collisions across 5000 calls with the same name are absent (32 bits of entropy)', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 5000; i++) seen.add(generateSlug('Same Name'));
    expect(seen.size).toBe(5000);
  });
});

describe('pathProblem (property)', () => {
  it('property: agrees with an independent decode-and-encode oracle on any percent-encoded path', () => {
    const seg = fc.oneof(
      fc.stringMatching(/^[a-z0-9-]{0,6}$/),
      fc.stringMatching(/^(?:%[0-9A-Fa-f]{2}){1,4}$/),
      fc.stringMatching(/^%[0-9A-Za-z]{0,2}$/),
    );
    fc.assert(
      fc.property(fc.array(seg, { maxLength: 6 }), (segments) => {
        const path = '/' + segments.join('/');
        let expected: ReturnType<typeof pathProblem> = null;
        for (const s of path.split('/')) {
          let d: string;
          try {
            d = decodeURIComponent(s);
          } catch {
            expected = 'malformed_percent_encoding';
            break;
          }
          if (d.includes('\u0000')) {
            expected = 'nul_in_segment';
            break;
          }
          if (!wellFormed(d)) {
            expected = 'lone_surrogate_in_segment';
            break;
          }
        }
        expect(pathProblem(path)).toBe(expected);
      }),
      { ...CFG, numRuns: 1000 },
    );
  });

  it.each([
    ['/', null],
    ['', null],
    ['/api/agencies/%zz', 'malformed_percent_encoding'],
    ['/a/%', 'malformed_percent_encoding'],
    ['/a/%E0%A4%A', 'malformed_percent_encoding'],
    ['/a/%00', 'nul_in_segment'],
    ['/a/%ED%A0%80', 'malformed_percent_encoding'], // encoded lone surrogate is not UTF-8
    ['/a/%2F%2e%2e', null],
    ['/%F0%9F%98%80', null],
  ])('%j -> %j', (p, expected) => {
    expect(pathProblem(p)).toBe(expected);
  });

  it('a raw lone surrogate in the path is flagged', () => {
    expect(pathProblem('/a/\ud800')).toBe('lone_surrogate_in_segment');
  });

  it('is linear: a 1 MB path with many segments is answered quickly (no ReDoS)', () => {
    const start = performance.now();
    pathProblem('/' + 'a/'.repeat(500_000));
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe('request schemas', () => {
  const uuid = '3f2b8c1e-9d4a-4e6b-8a1c-0d2e4f6a8b1c';

  it('text(): enforces bounds in code points at exactly min and max', () => {
    const s = text(2, 5);
    expect(s.safeParse('a').success).toBe(false);
    expect(s.safeParse('ab').success).toBe(true);
    expect(s.safeParse('abcde').success).toBe(true);
    expect(s.safeParse('abcdef').success).toBe(false);
    // zod 4 counts code points, not UTF-16 units: an emoji is one character here
    expect(s.safeParse('😀'.repeat(5)).success).toBe(true);
    expect(s.safeParse('😀'.repeat(6)).success).toBe(false);
  });

  it('text(): rejects NUL, lone surrogates, bidi controls; non-strings throw nothing', () => {
    const s = text(0, 100);
    for (const bad of ['a\u0000b', '\ud800', '‮evil', '⁦x', null, undefined, 5, {}, []]) {
      expect(s.safeParse(bad).success).toBe(false);
    }
    expect(s.safeParse('日本語 😀 ünï').success).toBe(true);
  });

  it('createAgencySchema: name 1..200 (the database limit), slug shape, strict', () => {
    expect(createAgencySchema.safeParse({ name: 'A' }).success).toBe(true);
    expect(createAgencySchema.safeParse({ name: '' }).success).toBe(false);
    expect(createAgencySchema.safeParse({ name: 'x'.repeat(200) }).success).toBe(true);
    expect(createAgencySchema.safeParse({ name: 'x'.repeat(201) }).success).toBe(false);
    expect(createAgencySchema.safeParse({ name: 'x'.repeat(400) }).success).toBe(false);
    expect(createAgencySchema.safeParse({ name: 'A', slug: 'a' }).success).toBe(true);
    expect(createAgencySchema.safeParse({ name: 'A', slug: 'a'.repeat(64) }).success).toBe(true);
    expect(createAgencySchema.safeParse({ name: 'A', slug: 'a'.repeat(65) }).success).toBe(false);
    for (const slug of ['-a', 'a-', 'A', 'a_b', 'a b', '', 'é']) {
      expect(createAgencySchema.safeParse({ name: 'A', slug }).success, slug).toBe(false);
    }
    for (const extra of ['role', 'agencyId', 'userId', 'owner', '__proto__', 'constructor']) {
      expect(
        createAgencySchema.safeParse(JSON.parse(`{"name":"A","${extra}":"x"}`)).success,
        extra,
      ).toBe(false);
    }
  });

  it('createAgencySchema: slug regex agrees with the generator for any generated slug', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 100 }), (n) => {
        expect(createAgencySchema.safeParse({ name: 'x', slug: generateSlug(n) }).success).toBe(
          true,
        );
      }),
      CFG,
    );
  });

  it('role schemas accept exactly owner|admin|agent (case-sensitive) and refuse everything else', () => {
    for (const role of ['owner', 'admin', 'agent']) {
      expect(changeRoleSchema.safeParse({ role }).success).toBe(true);
      expect(inviteSchema.safeParse({ email: 'a@b.co', role }).success).toBe(true);
    }
    fc.assert(
      fc.property(fc.anything(), (role) => {
        fc.pre(!['owner', 'admin', 'agent'].includes(role as string));
        expect(changeRoleSchema.safeParse({ role }).success).toBe(false);
      }),
      CFG,
    );
    for (const role of ['Owner', 'ADMIN', ' agent', 'superuser', '', 'owner\u0000']) {
      expect(changeRoleSchema.safeParse({ role }).success).toBe(false);
    }
  });

  it('inviteSchema: email 1..320 characters, role required, strict', () => {
    expect(inviteSchema.safeParse({ email: '', role: 'agent' }).success).toBe(false);
    expect(inviteSchema.safeParse({ email: 'x'.repeat(320), role: 'agent' }).success).toBe(true);
    expect(inviteSchema.safeParse({ email: 'x'.repeat(321), role: 'agent' }).success).toBe(false);
    expect(inviteSchema.safeParse({ email: 'a@b.co' }).success).toBe(false);
    expect(inviteSchema.safeParse({ email: 'a@b.co', role: 'agent', agencyId: uuid }).success).toBe(
      false,
    );
  });

  it('selectAgencySchema: exactly a 36-character UUID', () => {
    expect(selectAgencySchema.safeParse({ agencyId: uuid }).success).toBe(true);
    expect(selectAgencySchema.safeParse({ agencyId: uuid.toUpperCase() }).success).toBe(true);
    for (const agencyId of [
      uuid.slice(1),
      uuid + '0',
      `{${uuid}}`,
      '',
      'x'.repeat(36),
      ' ' + uuid.slice(1),
    ]) {
      expect(selectAgencySchema.safeParse({ agencyId }).success, agencyId).toBe(false);
    }
  });

  it('acceptInviteSchema: token 1..256, renameAgencySchema: name 1..200', () => {
    expect(acceptInviteSchema.safeParse({ token: 'a'.repeat(256) }).success).toBe(true);
    expect(acceptInviteSchema.safeParse({ token: 'a'.repeat(257) }).success).toBe(false);
    expect(acceptInviteSchema.safeParse({ token: '' }).success).toBe(false);
    expect(renameAgencySchema.safeParse({ name: 'ok' }).success).toBe(true);
    expect(renameAgencySchema.safeParse({}).success).toBe(false);
    expect(renameAgencySchema.safeParse({ name: 'x'.repeat(200) }).success).toBe(true);
    expect(renameAgencySchema.safeParse({ name: 'x'.repeat(201) }).success).toBe(false);
  });

  it('property: no schema throws on arbitrary JSON-ish input; each returns a result object', () => {
    fc.assert(
      fc.property(fc.anything({ withNullPrototype: true, withBigInt: true }), (v) => {
        for (const s of [
          createAgencySchema,
          renameAgencySchema,
          selectAgencySchema,
          changeRoleSchema,
          inviteSchema,
          acceptInviteSchema,
        ]) {
          expect(typeof s.safeParse(v).success).toBe('boolean');
        }
      }),
      CFG,
    );
  });
});

const failure = async (p: Promise<unknown>): Promise<{ status?: number; code: string }> => {
  try {
    await p;
  } catch (e) {
    const info = (e as { info?: { status: number; code: string } }).info;
    return info ?? { code: (e as DomainError).code };
  }
  throw new Error('expected a rejection');
};

describe('readJson', () => {
  const schema = z.object({ a: z.number() }).strict();
  const post = (body: string | undefined, headers: Record<string, string> = {}): Request =>
    new Request('http://x.test/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body }),
    });
  it('parses a valid body', async () => {
    expect(await readJson(post('{"a":1}'), schema)).toEqual({ a: 1 });
  });

  it('accepts content-type variants application/json; charset=utf-8 and any case', async () => {
    expect(
      await readJson(
        post('{"a":1}', { 'content-type': 'Application/JSON; charset=utf-8' }),
        schema,
      ),
    ).toEqual({ a: 1 });
  });

  it.each([
    'text/plain',
    'application/jsonx',
    'application/json-patch+json',
    'multipart/form-data',
    'application/x-www-form-urlencoded',
    '',
  ])('content-type %j is 415', async (ct) => {
    const req = new Request('http://x.test/', {
      method: 'POST',
      headers: ct === '' ? {} : { 'content-type': ct },
      body: '{"a":1}',
    });
    if (ct === '') req.headers.delete('content-type');
    expect(await failure(readJson(req, schema))).toMatchObject({
      status: 415,
      code: 'unsupported_media_type',
    });
  });

  it('body of exactly 16384 bytes is processed (400 from schema, not 413) and 16385 is 413', async () => {
    const pad = (n: number): string => '{"a":1,"b":"' + 'x'.repeat(n - 14) + '"}';
    expect(pad(16384)).toHaveLength(16384);
    expect(await failure(readJson(post(pad(16384)), schema))).toMatchObject({
      code: 'invalid_input',
    });
    expect(await failure(readJson(post(pad(16385)), schema))).toMatchObject({
      status: 413,
      code: 'payload_too_large',
    });
  });

  it('measures bytes, not characters: 8193 two-byte characters are too large', async () => {
    const body = JSON.stringify({ a: 1, b: 'é'.repeat(8193) });
    expect(body.length).toBeLessThan(16384 + 10);
    expect(await failure(readJson(post(body), schema))).toMatchObject({ status: 413 });
  });

  it('a lying small Content-Length does not bypass the byte check', async () => {
    const body = '{"a":1,"b":"' + 'x'.repeat(20000) + '"}';
    expect(await failure(readJson(post(body, { 'content-length': '5' }), schema))).toMatchObject({
      status: 413,
    });
  });

  it('D4: an empty chunked body (what Next.js hands over for a body past its buffer limit) is 413, an empty plain body is 400', async () => {
    const chunked = post('', { 'transfer-encoding': 'chunked' });
    expect(await failure(readJson(chunked, schema))).toMatchObject({
      status: 413,
      code: 'payload_too_large',
    });
    expect(await failure(readJson(post(''), schema))).toMatchObject({ code: 'invalid_input' });
    // A chunked body that did arrive is judged on its content.
    expect(
      await failure(readJson(post('{"a":', { 'transfer-encoding': 'chunked' }), schema)),
    ).toMatchObject({ code: 'invalid_input' });
  });

  it('a declared Content-Length over the limit is refused before reading', async () => {
    const req = post('{"a":1}', { 'content-length': '999999' });
    expect(await failure(readJson(req, schema))).toMatchObject({ status: 413 });
  });

  it.each([
    '',
    '{',
    'null',
    '[]',
    '"s"',
    '1',
    '{"a":"1"}',
    '{"a":1,"a":2,"x":1}',
    '\u0000',
    '{"a":1}garbage',
  ])('invalid JSON or shape %j is a clean invalid_input', async (body) => {
    expect(await failure(readJson(post(body), schema))).toMatchObject({ code: 'invalid_input' });
  });

  it('a __proto__ key cannot pollute the result and is refused by .strict()', async () => {
    expect(
      await failure(readJson(post('{"a":1,"__proto__":{"admin":true}}'), schema)),
    ).toMatchObject({ code: 'invalid_input' });
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
  });

  // P2-001 / SEC-02 (fixed): readJson used to cap the body at 16 KiB only after request.text() had buffered all
  // of a chunked body that carries no Content-Length. It now reads the stream and stops at the limit.
  it('P2-001: stops reading a chunked body near the 16 KiB limit', async () => {
    let produced = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (produced >= 40) return controller.close();
        produced++;
        controller.enqueue(new Uint8Array(64 * 1024).fill(120));
      },
    });
    const req = new Request('http://x.test/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect(await failure(readJson(req, schema))).toMatchObject({ status: 413 });
    expect(produced).toBeLessThan(5);
  });
});

describe('SEC-02: the 16 KiB cap is enforced while streaming', () => {
  const schema = z.object({ a: z.number() }).strict();
  const chunked = (chunks: Uint8Array[], onPull?: () => void): Request =>
    new Request('http://x.test/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = chunks.shift();
          if (next === undefined) return controller.close();
          onPull?.();
          controller.enqueue(next);
        },
      }),
      duplex: 'half',
    } as RequestInit);
  const enc = new TextEncoder();
  const json = (size: number): string => `{"a":1,"b":"${'x'.repeat(size - 14)}"}`;

  it('accepts a chunked body (no Content-Length) of exactly 16 384 bytes, split in small chunks', async () => {
    const bytes = enc.encode(json(16 * 1024));
    expect(bytes.byteLength).toBe(16 * 1024);
    const parts: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; i += 1000) parts.push(bytes.slice(i, i + 1000));
    const schemaB = z.object({ a: z.number(), b: z.string() }).strict();
    expect(await readJson(chunked(parts), schemaB)).toMatchObject({ a: 1 });
  });

  it('refuses a chunked body one byte over, and stops pulling once it is over', async () => {
    let pulled = 0;
    const bytes = enc.encode(json(16 * 1024 + 1));
    const parts: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; i += 1024) parts.push(bytes.slice(i, i + 1024));
    for (let i = 0; i < 500; i++) parts.push(new Uint8Array(1024).fill(120));
    expect(
      await failure(
        readJson(
          chunked(parts, () => pulled++),
          schema,
        ),
      ),
    ).toMatchObject({
      status: 413,
      code: 'payload_too_large',
    });
    expect(pulled).toBeLessThan(40);
  });

  it('refuses a body of many tiny chunks that adds up to more than the limit', async () => {
    const parts = Array.from({ length: 20_000 }, () => new Uint8Array(1).fill(32));
    expect(await failure(readJson(chunked(parts), schema))).toMatchObject({ status: 413 });
  });

  it('decodes multi-byte characters split across chunk boundaries', async () => {
    const bytes = enc.encode('{"a":1,"b":"héllo wörld ✓"}');
    const schemaB = z.object({ a: z.number(), b: z.string() }).strict();
    const parts = Array.from(bytes, (byte) => Uint8Array.of(byte));
    expect(await readJson(chunked(parts), schemaB)).toEqual({ a: 1, b: 'héllo wörld ✓' });
  });

  it('a request with no body is invalid_input, not a crash', async () => {
    const req = new Request('http://x.test/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(await failure(readJson(req, schema))).toMatchObject({ code: 'invalid_input' });
  });
});

describe('http helpers', () => {
  it('agencyIdParam lower-cases a UUID and refuses everything else with invalid_input', () => {
    const id = '3F2B8C1E-9D4A-4E6B-8A1C-0D2E4F6A8B1C';
    expect(agencyIdParam(id)).toBe(id.toLowerCase());
    for (const bad of ['', 'x', id + ' ', id.slice(1), '../' + id, id.replace(/-/g, '')]) {
      expect(() => agencyIdParam(bad), bad).toThrow(DomainError);
    }
  });

  it('json() sets no-store and carries every cookie as its own Set-Cookie header', () => {
    const r = json({ ok: true }, { status: 201, cookies: ['a=1', 'b=2'] });
    expect(r.status).toBe(201);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
  });

  it('redirectTo() is relative, no-store, 303 by default', () => {
    const r = redirectTo('/team');
    expect([r.status, r.headers.get('location'), r.headers.get('cache-control')]).toEqual([
      303,
      '/team',
      'no-store',
    ]);
    expect(redirectTo('/x', { status: 302 }).status).toBe(302);
  });
});
