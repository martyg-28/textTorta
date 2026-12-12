import { describe, expect, it } from 'vitest';
import { DomainError } from '../db/errors';
import {
  US_REGIONS,
  decodeCursor,
  decodeListCursor,
  encodeCursor,
  encodeListCursor,
} from './index';

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof DomainError ? e.code : 'other';
  }
  return undefined;
};

const ID = '3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b';
const CREATED = '2026-12-12T10:11:12.123456Z';
const enc = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');

describe('search cursor', () => {
  const key = { s: 2, t: 1, m: 5000, c: CREATED, i: ID };

  it('round-trips the key the database made', () => {
    expect(decodeCursor('ann', encodeCursor('ann', key))).toEqual(key);
  });

  it('is opaque url-safe text', () => {
    expect(encodeCursor('ann', key)).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('is bound to the query it was made for', () => {
    const cursor = encodeCursor('ann', key);
    expect(code(() => decodeCursor('anne', cursor))).toBe('invalid_input');
    expect(code(() => decodeCursor('', cursor))).toBe('invalid_input');
  });

  it('refuses anything that is not a cursor this module made', () => {
    const good = JSON.parse(
      Buffer.from(encodeCursor('ann', key), 'base64url').toString(),
    ) as Record<string, unknown>;
    for (const bad of [
      '',
      'not base64 !!',
      Buffer.from('not json').toString('base64url'),
      enc(null),
      enc([]),
      enc('x'),
      enc({ ...good, v: 2 }),
      enc({ ...good, f: 'zzzz' }),
      enc({ ...good, k: 'x' }),
      enc({ ...good, k: [1] }),
      enc({ ...good, k: null }),
      'A'.repeat(901),
    ]) {
      expect(
        code(() => decodeCursor('ann', bad)),
        bad.slice(0, 30),
      ).toBe('invalid_input');
    }
  });
});

describe('list cursor', () => {
  it('round-trips (created_at to the microsecond, id)', () => {
    expect(decodeListCursor(encodeListCursor(CREATED, ID))).toEqual({ createdAt: CREATED, id: ID });
  });

  it('refuses anything that is not a cursor this module made', () => {
    for (const bad of [
      '',
      'not base64 !!',
      enc(null),
      enc({ v: 2, k: [CREATED, ID] }),
      enc({ v: 1, k: [CREATED] }),
      enc({ v: 1, k: [CREATED, 'not-a-uuid'] }),
      enc({ v: 1, k: ['2026-12-12', ID] }),
      enc({ v: 1, k: [CREATED, ID, 'extra'] }),
      enc({ v: 1, k: [1, 2] }),
      'A'.repeat(301),
    ]) {
      expect(
        code(() => decodeListCursor(bad)),
        bad.slice(0, 30),
      ).toBe('invalid_input');
    }
  });
});

describe('regions', () => {
  it('lists 50 states, DC and five territories exactly once', () => {
    expect(new Set(US_REGIONS).size).toBe(US_REGIONS.length);
    expect(US_REGIONS).toHaveLength(56);
    for (const r of US_REGIONS) expect(r).toMatch(/^[A-Z]{2}$/);
  });
});
