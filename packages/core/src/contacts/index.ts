import { createHash } from 'node:crypto';
import { DomainError } from '../db/errors';
import { looksLikePhoneQuery, phonePrefix } from '../phone';
import { isCleanText } from '../text';

/** Where a contact came from. Only `manual` is written by the application today; the rest are reserved. */
export const CONTACT_SOURCES = ['manual', 'import', 'research_promotion', 'inbound'] as const;
export type ContactSource = (typeof CONTACT_SOURCES)[number];

/** US states, the District of Columbia and the territories on the +1 plan (the database accepts exactly these). */
export const US_REGIONS = [
  'AL',
  'AK',
  'AZ',
  'AR',
  'CA',
  'CO',
  'CT',
  'DE',
  'DC',
  'FL',
  'GA',
  'HI',
  'ID',
  'IL',
  'IN',
  'IA',
  'KS',
  'KY',
  'LA',
  'ME',
  'MD',
  'MA',
  'MI',
  'MN',
  'MS',
  'MO',
  'MT',
  'NE',
  'NV',
  'NH',
  'NJ',
  'NM',
  'NY',
  'NC',
  'ND',
  'OH',
  'OK',
  'OR',
  'PA',
  'RI',
  'SC',
  'SD',
  'TN',
  'TX',
  'UT',
  'VT',
  'VA',
  'WA',
  'WV',
  'WI',
  'WY',
  'AS',
  'GU',
  'MP',
  'PR',
  'VI',
] as const;
export type UsRegion = (typeof US_REGIONS)[number];

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 100;
export const MAX_QUERY_LENGTH = 100;
/** Name search needs at least one word of this many characters: shorter ones cannot use the trigram index. */
export const MIN_NAME_TERM_LENGTH = 3;
/**
 * The most matches a name search ranks. Ranking by similarity has to look at every match, so a term that
 * starts half the agency's contacts would cost a pass over all of them; instead the first MAX_NAME_MATCHES
 * matches (in index order) are ranked among themselves. A broader search than that should be narrowed.
 */
export const MAX_NAME_MATCHES = 1000;
const MAX_NAME_TERMS = 5;

/** How a search box value is understood. */
export type ContactQuery =
  | { kind: 'all' }
  /** Prefix of an E.164 number, for example `+1415`. */
  | { kind: 'phone'; prefix: string }
  /** Prefix of an email address, lower-cased. */
  | { kind: 'email'; prefix: string }
  /**
   * Every term must start the first name, last name or company (lower-case); ranked by similarity to `text`.
   */
  | { kind: 'name'; terms: string[]; text: string };

/**
 * Classify a search box value: digits and phone punctuation search phone numbers by prefix, anything with
 * an `@` searches email addresses by prefix, anything else searches names and companies. Throws
 * DomainError('invalid_input') for a value that is too long, holds a NUL or lone surrogate, or is a name
 * search without a word of at least MIN_NAME_TERM_LENGTH characters.
 */
export function classifyQuery(input: string | undefined): ContactQuery {
  const q = (input ?? '').trim();
  if (q === '') return { kind: 'all' };
  if (q.length > MAX_QUERY_LENGTH || !isCleanText(q)) throw new DomainError('invalid_input');
  if (looksLikePhoneQuery(q)) {
    const prefix = phonePrefix(q);
    if (prefix === null) throw new DomainError('invalid_input');
    return { kind: 'phone', prefix };
  }
  if (q.includes('@')) return { kind: 'email', prefix: q.toLowerCase() };
  const terms = q
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t !== '');
  if (terms.length > MAX_NAME_TERMS || !terms.some((t) => t.length >= MIN_NAME_TERM_LENGTH)) {
    throw new DomainError('invalid_input');
  }
  return { kind: 'name', terms, text: terms.join(' ') };
}

/**
 * The first string greater than every string that starts with `prefix`, under bytewise ordering (the "C"
 * collation, or text_pattern_ops): the prefix followed by the highest code point. A prefix search is the
 * range `value >= prefix and value < prefixUpperBound(prefix)`. It is a range, not LIKE, on purpose: the
 * comparison operators are leakproof, so PostgreSQL may use them to drive an index on a table with row-level
 * security; LIKE is not, and cannot (see migration 0013).
 */
export const prefixUpperBound = (prefix: string): string => `${prefix}\u{10FFFF}`;

/** The position after the last row of a page; what the next page starts from. */
export type ContactCursorKey =
  | { kind: 'all'; createdAt: string; id: string }
  | { kind: 'phone'; phone: string }
  | { kind: 'email'; email: string; id: string }
  | { kind: 'name'; similarity: string; id: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CREATED_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/** A fingerprint of the search a cursor belongs to, so a cursor cannot be replayed against another search. */
function fingerprint(query: ContactQuery): string {
  const text =
    query.kind === 'all'
      ? 'all'
      : query.kind === 'name'
        ? `name\0${query.text}`
        : `${query.kind}\0${query.prefix}`;
  return createHash('sha256').update(text, 'utf8').digest('base64url').slice(0, 16);
}

/**
 * An opaque cursor: base64url of a small JSON document holding the sort key of the last row and a
 * fingerprint of the search. It is validated strictly on the way in (shape, lengths, formats), not signed:
 * it carries no authority, because every query filters by the caller's agency whatever the cursor says, so a
 * forged cursor can only move the caller around their own rows.
 */
export function encodeCursor(query: ContactQuery, key: ContactCursorKey): string {
  const k: string[] =
    key.kind === 'all'
      ? [key.createdAt, key.id]
      : key.kind === 'phone'
        ? [key.phone]
        : key.kind === 'email'
          ? [key.email, key.id]
          : [key.similarity, key.id];
  return Buffer.from(
    JSON.stringify({ v: 1, m: query.kind, f: fingerprint(query), k }),
    'utf8',
  ).toString('base64url');
}

/** The key inside `cursor`, which must have been made for this very search; DomainError('invalid_input') otherwise. */
export function decodeCursor(query: ContactQuery, cursor: string): ContactCursorKey {
  const bad = (): never => {
    throw new DomainError('invalid_input');
  };
  if (cursor.length > 600 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return bad();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return bad();
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return bad();
  const { v, m, f, k } = parsed as Record<string, unknown>;
  if (v !== 1 || m !== query.kind || f !== fingerprint(query)) return bad();
  if (!Array.isArray(k) || !k.every((x): x is string => typeof x === 'string')) return bad();
  const [a, b] = k as [string | undefined, string | undefined];
  switch (query.kind) {
    case 'all':
      return k.length === 2 &&
        a !== undefined &&
        b !== undefined &&
        CREATED_RE.test(a) &&
        UUID_RE.test(b)
        ? { kind: 'all', createdAt: a, id: b }
        : bad();
    case 'phone':
      return k.length === 1 && a !== undefined && /^\+1\d{1,10}$/.test(a)
        ? { kind: 'phone', phone: a }
        : bad();
    case 'email':
      return k.length === 2 &&
        a !== undefined &&
        b !== undefined &&
        a.length <= 254 &&
        isCleanText(a) &&
        UUID_RE.test(b)
        ? { kind: 'email', email: a, id: b }
        : bad();
    case 'name':
      return k.length === 2 &&
        a !== undefined &&
        b !== undefined &&
        /^[01](?:\.\d{1,4})?$/.test(a) &&
        UUID_RE.test(b)
        ? { kind: 'name', similarity: a, id: b }
        : bad();
  }
}

/** A contact as the API and the pages show it. There is no consent or messaging field: a contact has none. */
export interface Contact {
  id: string;
  /** E.164, for example `+14155550123`. */
  phone: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  company: string | null;
  region: UsRegion | null;
  source: ContactSource;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ContactPage {
  contacts: Contact[];
  /** Whether another page follows. There is no total: counting every row on each request does not scale. */
  hasMore: boolean;
  /** Pass as `cursor` to get the next page; null on the last page. */
  nextCursor: string | null;
}
