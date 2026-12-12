import { describe, expect, it } from 'vitest';
import { DomainError } from '../db/errors';
import {
  MAX_QUERY_LENGTH,
  US_REGIONS,
  classifyQuery,
  decodeCursor,
  encodeCursor,
  prefixUpperBound,
  type ContactCursorKey,
  type ContactQuery,
} from './index';

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof DomainError ? e.code : 'other';
  }
  return undefined;
};

describe('classifyQuery', () => {
  it('an empty box lists everything', () => {
    expect(classifyQuery(undefined)).toEqual({ kind: 'all' });
    expect(classifyQuery('   ')).toEqual({ kind: 'all' });
  });

  it('digits and phone punctuation search phone numbers by E.164 prefix', () => {
    expect(classifyQuery('(415) 555')).toEqual({ kind: 'phone', prefix: '+1415555' });
    expect(classifyQuery('+1 415')).toEqual({ kind: 'phone', prefix: '+1415' });
    expect(classifyQuery('415-555-0123')).toEqual({ kind: 'phone', prefix: '+14155550123' });
  });

  it('an @ searches email addresses by lower-case prefix', () => {
    expect(classifyQuery(' Ada.L@Ex')).toEqual({ kind: 'email', prefix: 'ada.l@ex' });
    expect(classifyQuery('@example')).toEqual({ kind: 'email', prefix: '@example' });
  });

  it('anything else is a name search on lower-cased terms, needing one word of three letters', () => {
    expect(classifyQuery('Ada  LOVELACE')).toEqual({
      kind: 'name',
      terms: ['ada', 'lovelace'],
      text: 'ada lovelace',
    });
    expect(classifyQuery('jo smith')).toMatchObject({ kind: 'name', terms: ['jo', 'smith'] });
    expect(code(() => classifyQuery('ab'))).toBe('invalid_input');
    expect(code(() => classifyQuery('ab cd'))).toBe('invalid_input');
    expect(code(() => classifyQuery('a b c d e f'))).toBe('invalid_input');
  });

  it('refuses text that is too long, holds a NUL or has a lone surrogate', () => {
    expect(code(() => classifyQuery('x'.repeat(MAX_QUERY_LENGTH + 1)))).toBe('invalid_input');
    expect(code(() => classifyQuery('ann\u0000'))).toBe('invalid_input');
    expect(code(() => classifyQuery('ann\ud800'))).toBe('invalid_input');
    expect(classifyQuery('x'.repeat(MAX_QUERY_LENGTH))).toMatchObject({ kind: 'name' });
  });

  it('treats SQL and pattern characters as plain letters of a name term', () => {
    expect(classifyQuery("o'brien; drop table contacts")).toMatchObject({ kind: 'name' });
    expect(classifyQuery('%%%')).toMatchObject({ kind: 'name', terms: ['%%%'] });
  });
});

describe('prefixUpperBound', () => {
  it('sorts after every string that starts with the prefix, bytewise, and before the next prefix', () => {
    const bound = prefixUpperBound('+1415');
    for (const inside of ['+1415', '+14155550123', '+1415￿', '+1415zzz']) {
      expect(Buffer.compare(Buffer.from(inside), Buffer.from(bound)), inside).toBeLessThan(0);
    }
    expect(Buffer.compare(Buffer.from('+1416'), Buffer.from(bound))).toBeGreaterThan(0);
  });
});

const ID = '3f0c1d2e-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const CREATED = '2026-12-12T10:11:12.123456Z';

describe('cursors', () => {
  const cases: [ContactQuery, ContactCursorKey][] = [
    [{ kind: 'all' }, { kind: 'all', createdAt: CREATED, id: ID }],
    [
      { kind: 'phone', prefix: '+1415' },
      { kind: 'phone', phone: '+14155550123' },
    ],
    [
      { kind: 'email', prefix: 'ada@' },
      { kind: 'email', email: 'ada@example.test', id: ID },
    ],
    [
      { kind: 'name', terms: ['ada'], text: 'ada' },
      { kind: 'name', similarity: '0.4375', id: ID },
    ],
  ];

  it.each(cases)('round-trips for %j', (query, key) => {
    expect(decodeCursor(query, encodeCursor(query, key))).toEqual(key);
  });

  it('is opaque url-safe text', () => {
    const [query, key] = cases[0] as [ContactQuery, ContactCursorKey];
    expect(encodeCursor(query, key)).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('is bound to the search it was made for', () => {
    const [query, key] = cases[2] as [ContactQuery, ContactCursorKey];
    const cursor = encodeCursor(query, key);
    expect(code(() => decodeCursor({ kind: 'email', prefix: 'bob@' }, cursor))).toBe(
      'invalid_input',
    );
    expect(code(() => decodeCursor({ kind: 'all' }, cursor))).toBe('invalid_input');
    expect(code(() => decodeCursor({ kind: 'phone', prefix: '+1' }, cursor))).toBe('invalid_input');
  });

  it('refuses anything that is not a cursor this module made', () => {
    const [query, key] = cases[0] as [ContactQuery, ContactCursorKey];
    const good = JSON.parse(
      Buffer.from(encodeCursor(query, key), 'base64url').toString(),
    ) as Record<string, unknown>;
    const enc = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
    for (const bad of [
      '',
      'not base64 !!',
      Buffer.from('not json').toString('base64url'),
      enc(null),
      enc([]),
      enc('x'),
      enc({ ...good, v: 2 }),
      enc({ ...good, m: 'phone' }),
      enc({ ...good, f: 'zzzz' }),
      enc({ ...good, k: 'x' }),
      enc({ ...good, k: [CREATED] }),
      enc({ ...good, k: [CREATED, 'not-a-uuid'] }),
      enc({ ...good, k: ['2026-12-12', ID] }),
      enc({ ...good, k: [CREATED, ID, 'extra'] }),
      enc({ ...good, k: [1, 2] }),
      'A'.repeat(601),
    ]) {
      expect(
        code(() => decodeCursor(query, bad)),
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
