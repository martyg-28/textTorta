import { createHash } from 'node:crypto';
import { DomainError } from '../db/errors';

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
/** The longest searchable field (company, 200 characters), so that any one value can be typed in full. */
export const MAX_QUERY_LENGTH = 200;
/**
 * The shortest search that is accepted, in characters not counting spaces (a phone prefix needs 3 digits
 * and is judged by the database). The database enforces it too and answers `query_too_short`.
 */
export const MIN_QUERY_LENGTH = 2;
/**
 * The most candidates the best-effort (substring) part of a search looks at; a search with more is
 * `partial`. The database owns the number (app_contact_search); this copy is for tests and documentation.
 */
export const SEARCH_CANDIDATE_BUDGET = 2_000;

/** A fingerprint of the search a cursor belongs to, so a cursor cannot be replayed against another search. */
function fingerprint(q: string): string {
  return createHash('sha256').update(q, 'utf8').digest('base64url').slice(0, 16);
}

/**
 * An opaque cursor for a search: base64url of a small JSON document holding the sort key of the last row
 * (built and validated by app_contact_search, which takes it back as its `p_after`) and a fingerprint of
 * the query. It carries no authority: the function derives the agency from the caller, whatever the cursor
 * says, so a forged cursor can only move the caller around their own matches.
 */
export function encodeCursor(q: string, key: unknown): string {
  return Buffer.from(JSON.stringify({ v: 1, f: fingerprint(q), k: key }), 'utf8').toString(
    'base64url',
  );
}

/** The key inside `cursor`, which must have been made for this very query; DomainError('invalid_input') otherwise. */
export function decodeCursor(q: string, cursor: string): Record<string, unknown> {
  const bad = (): never => {
    throw new DomainError('invalid_input');
  };
  if (cursor.length > 900 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return bad();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return bad();
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return bad();
  const { v, f, k } = parsed as Record<string, unknown>;
  if (v !== 1 || f !== fingerprint(q)) return bad();
  if (typeof k !== 'object' || k === null || Array.isArray(k)) return bad();
  return k as Record<string, unknown>;
}

/** The cursor of the plain, newest-first listing: the position after the last row. */
export function encodeListCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ v: 1, k: [createdAt, id] }), 'utf8').toString('base64url');
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CREATED_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export function decodeListCursor(cursor: string): { createdAt: string; id: string } {
  const bad = (): never => {
    throw new DomainError('invalid_input');
  };
  if (cursor.length > 300 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return bad();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return bad();
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return bad();
  const { v, k } = parsed as Record<string, unknown>;
  if (v !== 1 || !Array.isArray(k) || k.length !== 2) return bad();
  const [a, b] = k as unknown[];
  if (typeof a !== 'string' || typeof b !== 'string') return bad();
  if (!CREATED_RE.test(a) || !UUID_RE.test(b)) return bad();
  return { createdAt: a, id: b };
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
  /**
   * The contacts of this page. A search page can hold fewer than `limit`, even none, and still have a
   * `nextCursor`: the search stops after a fixed amount of work and the next page continues from there.
   */
  items: Contact[];
  /**
   * Pass as `cursor` to get the next page; null when there is none. There is no total: counting every row on
   * each request does not scale.
   */
  nextCursor: string | null;
  /**
   * Only a search sets it. The contacts whose phone, name, company or email STARTS with what was typed are
   * all there, page after page. The others (the query occurs inside a word) are best effort: `partial` is
   * true when that part was cut short at SEARCH_CANDIDATE_BUDGET candidates, or skipped because no word of
   * the query has 3 characters. It reads the same on every page of one search.
   */
  partial: boolean;
}
