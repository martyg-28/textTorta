import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, searchContacts, type Database } from '../src';
import {
  cleanupTestResources,
  createTenancyTestDatabase,
  type TenancyTestDatabase,
} from '../src/testing';
import { asActor, makeTeam, withClient, type Team } from './helpers';

/**
 * Completeness, judged by a reference that shares no rule with the search: the RAW stored values, lower-cased
 * and with runs of white space made one space, and a plain `startsWith` or `includes`. Whatever that finds for
 * a piece of a stored value, the search must return:
 *   - every contact whose phone, full name, last name, company or email starts with it, always;
 *   - for a query that is not a phone number and an answer that is not `partial`, every contact that holds
 *     each of its words.
 * The search may return more (it also folds accents and apostrophes); this file does not judge that.
 */

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;
let team: Team;

/** Longest query the search accepts. */
const CAP = 200;

interface Row {
  id: string;
  phone: string;
  first: string | null;
  last: string | null;
  company: string | null;
  email: string | null;
}
let rows: Row[] = [];

const plain = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim();

const fullName = (r: Row): string => `${r.first ?? ''} ${r.last ?? ''}`.trim();
const fields = (r: Row): string[] =>
  [fullName(r), r.last, r.company, r.email].filter((v): v is string => v !== null && v !== '');

function makeContacts(): Omit<Row, 'id'>[] {
  let state = 20261222;
  const next = (n: number): number => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor(state / 65536) % n;
  };
  const pick = <T>(list: readonly T[]): T => list[next(list.length)] as T;
  const word = (): string =>
    pick([
      'the', 'law', 'offices', 'of', 'smith', 'and', 'associates', 'north', 'valley', 'roofing',
      'AB', 'CO', 'holdings', 'group', 'llc', '24', '365', '7025551234', '8675309000', '702-555-1234',
      '(702) 555', 'Zoë', 'garden', 'supply',
    ]); // prettier-ignore
  const gap = (): string => pick([' ', ' ', ' ', '  ', '    ']);
  const words = (n: number): string =>
    Array.from({ length: n }, word).reduce((all, w) => (all === '' ? w : all + gap() + w), '');
  /** A value of about `length` characters, never ending in a space. */
  const long = (length: number): string => words(80).slice(0, length).trimEnd();
  const digits = (): string =>
    pick(['7025551234', '8675309000', '7025550000', '212555', '1234567']);
  return Array.from({ length: 240 }, (_, n) => {
    const company =
      n % 6 === 0
        ? null
        : n % 6 === 1
          ? long(100 + next(101))
          : n % 6 === 2
            ? `${digits()}${gap()}${words(1 + next(3))}`
            : words(1 + next(12));
    const email =
      n % 5 === 0
        ? null
        : n % 5 === 1
          ? `${digits()}.${n}@txt.example`
          : n % 5 === 2
            ? `${'e'.repeat(60)}${n}@${'f'.repeat(60)}.${'g'.repeat(20 + next(40))}.test`
            : n % 5 === 3
              ? `${digits()}@d${n}.example`
              : `person${n}@example.test`;
    return {
      phone: `+1${pick(['702', '867', '212'])}555${String(n).padStart(4, '0')}`,
      first:
        n % 7 === 0
          ? null
          : n % 11 === 0
            ? long(100)
            : words(1 + next(2))
                .slice(0, 100)
                .trim(),
      last:
        n % 9 === 0
          ? null
          : n % 11 === 0
            ? long(99)
            : words(1 + next(3))
                .slice(0, 100)
                .trim(),
      company,
      email,
    };
  });
}

beforeAll(async () => {
  t = await createTenancyTestDatabase();
  dbs.push(t);
  db = await createDatabase(
    { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
    { max: 4 },
  );
  team = await makeTeam(db, t.ownerUrl, 'complete');
  const made = makeContacts();
  await withClient(t.ownerUrl, async (c) => {
    const inserted = await c.query<{ id: string; phone_e164: string }>(
      `insert into contacts (agency_id, phone_e164, first_name, last_name, company, email, source, created_by)
       select $1, x.phone, x.first, x.last, x.company, x.email, 'import', $2
         from jsonb_to_recordset($3::jsonb)
              as x(phone text, first text, last text, company text, email text)
       returning id, phone_e164`,
      [team.agencyId, team.owner.userId, JSON.stringify(made)],
    );
    const ids = new Map(inserted.rows.map((r) => [r.phone_e164, r.id]));
    rows = made.map((m) => ({ ...m, id: ids.get(m.phone) as string }));
    await c.query('vacuum analyze contacts');
  });
}, 300_000);

afterAll(async () => {
  await db.close();
  await cleanupTestResources(dbs, []);
});

async function search(q: string): Promise<{ ids: Set<string>; partial: boolean }> {
  const ids = new Set<string>();
  let cursor: string | undefined;
  let returned = 0;
  let partial: boolean;
  do {
    const page = await searchContacts(db, asActor(team.owner.userId, team.agencyId), {
      q,
      limit: 100,
      ...(cursor === undefined ? {} : { cursor }),
    });
    returned += page.items.length;
    for (const c of page.items) ids.add(c.id);
    partial = page.partial;
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  expect(returned, `no contact twice for ${JSON.stringify(q)}`).toBe(ids.size);
  return { ids, partial };
}

/** The national digits of a query made only of digits and phone punctuation, else null. */
function phoneDigits(q: string): string | null {
  if (!/^[0-9 ().+-]+$/.test(q)) return null;
  const national = q.replace(/[^0-9]/g, '').replace(/^1/, '');
  return national.length >= 3 ? national : null;
}

/** Search for `typed` and compare with the raw reference. Returns how many contacts had to be found. */
async function check(typed: string): Promise<number> {
  const q = plain(typed);
  const digits = phoneDigits(q);
  // The documented minimum: two characters that are not spaces, or three digits.
  if (digits === null && q.replace(/ /g, '').length < 2) return 0;
  const starts = rows.filter(
    (r) =>
      fields(r).some((v) => plain(v).startsWith(q)) ||
      (digits !== null && r.phone.startsWith(`+1${digits}`)),
  );
  const got = await search(typed);
  const missing = (expected: Row[]): string[] =>
    expected.filter((r) => !got.ids.has(r.id)).map((r) => JSON.stringify(r));
  expect(missing(starts), `starts with ${JSON.stringify(typed)}`).toEqual([]);
  if (digits !== null || got.partial) return starts.length;
  const terms = q.split(' ');
  const inside = rows.filter((r) => {
    const texts = [r.first, r.last, r.company, r.email].map((v) => plain(v ?? ''));
    return terms.every((term) => texts.some((v) => v.includes(term)));
  });
  expect(missing(inside), `holds the words of ${JSON.stringify(typed)}`).toEqual([]);
  return inside.length;
}

describe('completeness against the raw stored values', () => {
  it('every whole value (up to the cap) finds its contact: digits, many words, double spaces, 100 to 200 characters', async () => {
    const values = new Set(rows.flatMap(fields).map((v) => v.slice(0, CAP).trim()));
    const all = [...values];
    expect(all.filter((v) => v.length > 100).length).toBeGreaterThan(40);
    expect(all.filter((v) => v.includes('  ')).length).toBeGreaterThan(100);
    expect(all.filter((v) => v.split(/\s+/).length > 5).length).toBeGreaterThan(50);
    expect(all.filter((v) => /^[0-9]{7}/.test(v)).length).toBeGreaterThan(20);
    for (const value of all) expect(await check(value), value).toBeGreaterThan(0);
  }, 600_000);

  it('generated beginnings and inner pieces of stored values, with any case and spacing', async () => {
    let found = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.nat(239),
        fc.nat(3),
        fc.oneof({ weight: 3, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.nat(60) }),
        fc.oneof(fc.integer({ min: 2, max: 20 }), fc.integer({ min: 2, max: CAP })),
        fc.constantFrom('as-is', 'upper', 'lower', 'one-space', 'two-spaces'),
        async (at, field, from, length, style) => {
          const values = fields(rows[at] as Row);
          if (values.length === 0) return;
          const value = values[field % values.length] as string;
          let q = value
            .slice(Math.min(from, value.length - 1))
            .slice(0, length)
            .trim();
          if (style === 'upper') q = q.toUpperCase();
          if (style === 'lower') q = q.toLowerCase();
          if (style === 'one-space') q = q.replace(/\s+/g, ' ');
          if (style === 'two-spaces') q = q.replace(/\s+/g, '  ');
          q = q.slice(0, CAP);
          if (q === '') return;
          found += await check(q);
        },
      ),
      { numRuns: 400, seed: 20261222, endOnFailure: true },
    );
    expect(found).toBeGreaterThan(1000);
  }, 600_000);
});
