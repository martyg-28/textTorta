import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDatabase,
  DomainError,
  searchContacts,
  SEARCH_CANDIDATE_BUDGET,
  type Database,
} from '../src';
import {
  cleanupTestResources,
  createTenancyTestDatabase,
  type TenancyTestDatabase,
} from '../src/testing';
import { asActor, makeTeam, withClient, type Team } from './helpers';

/**
 * The search against a naive reference written here in TypeScript, on a fixture of 5,000 contacts and 240
 * generated queries. The reference knows nothing about indexes, tiers of work or budgets: it folds every
 * field of every contact and filters. What must agree:
 *   - part 0 (phone prefix) and part 1 (a field starts with the query): the same contacts in the same order,
 *     completely, whatever the page size;
 *   - part 2 (every word occurs somewhere): exactly the reference when the search was not cut short; when it
 *     was (`partial`), every contact returned is one of the reference's, none twice, newest first;
 *   - `partial` itself: true exactly when no word has 3 characters, or more than the budget of contacts hold
 *     every 3-character key the search asks the index for.
 */

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;
let team: Team;
let other: Team;

interface Row {
  id: string;
  phone: string;
  first: string | null;
  last: string | null;
  company: string | null;
  email: string | null;
  created: string;
  // Folded once, by the reference's own fold.
  name: string;
  lastF: string | null;
  companyF: string | null;
  emailF: string | null;
  text: string;
}
let rows: Row[] = [];

/** The fold of contact_search_fold, written independently (the fixture stays inside what both lower-case alike). */
const fold = (s: string): string =>
  s
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[̀-ͯ]/g, '')
    .replace(/ł/g, 'l')
    .replace(/ø/g, 'o')
    .replace(/đ/g, 'd')
    .replace(/ı/g, 'i')
    .replace(/ß/g, 'ss')
    .replace(/æ/g, 'ae')
    .replace(/œ/g, 'oe')
    .replace(/['‘’ʼ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

const FIRSTS = [
  'Ann', 'Anna', 'Annabel', 'Anne-Marie', 'Bob', 'Zoë', 'Łukasz', 'José', 'Søren', 'D’Arcy',
  "De'Andre", 'ＡＮＮ', 'Müller', 'Grace', 'Ada', 'Roofingco', 'Smith', 'Li', 'Al', 'Æsa',
]; // prettier-ignore
const LASTS = [
  'Smith', 'Smithers', 'Smythe', "O'Brien", 'O’Brien', 'OBrien', 'Straße', 'Strasse', 'Müller',
  'Muller', 'Annan', 'Hopper', 'Lovelace', 'Ng', 'Roofing', 'Đorđević', 'Garcia-Lopez', 'St. John',
  'van der Berg', 'Ætherton', 'De  la   Cruz',
]; // prettier-ignore
const COMPANIES = [
  'Sunrise Roofing', 'Roofingco', 'Acme Co', 'Acme Supply', '212 Roofing', 'Company', 'Smith & Sons',
  'Œuvre Studio', '100% Pure', 'a_b Supply', 'Ann Arbor Tools', 'North-East Roofing', 'Café Zoë',
  'Example Works', 'Annex', 'AB  CO', '2125550 Towing', '212-555 Movers',
  'The Law Offices of Smith and Associates',
]; // prettier-ignore
const DOMAINS = ['example.test', 'example.com', 'sunrise.test', 'roofing.example', 'ann.test'];
const AREAS = ['212', '415', '646', '718'];

const bytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
const startsWith = (value: string | null, q: string): boolean => value?.startsWith(q) ?? false;

/** Field of part 1 a contact belongs to: 0 full name, 1 last name, 2 company, 3 email; -1 none. */
function fieldOf(r: Row, q: string): number {
  if (r.name.startsWith(q)) return 0;
  if (r.first !== null && startsWith(r.lastF, q)) return 1;
  if (startsWith(r.companyF, q)) return 2;
  if (startsWith(r.emailF, q)) return 3;
  return -1;
}
const keyOf = (r: Row, f: number): string =>
  [...((f === 0 ? r.name : f === 1 ? r.lastF : f === 2 ? r.companyF : r.emailF) ?? '')]
    .slice(0, 64)
    .join('');

interface Expected {
  error?: 'query_too_short';
  head: string[]; // parts 0 and 1, complete and ordered
  tail: string[]; // part 2 as it would be with no budget, ordered
  partial: boolean;
}

function reference(typed: string): Expected {
  const q = typed.trim();
  const folded = fold(q);
  let phone: string | null = null;
  // A phone query is searched as text as typed and then as its digits.
  const texts = [folded];
  let digitsOnly: string | null = null;
  const nq = q.normalize('NFKC');
  if (/^[0-9\s().+-]+$/.test(nq) && /[0-9]/.test(nq)) {
    const digits = nq.replace(/[^0-9]/g, '');
    const national = digits.startsWith('1') ? digits.slice(1) : digits;
    if (national.length >= 3) {
      phone = `+1${national}`;
      digitsOnly = digits;
      if (digits !== folded) texts.push(digits);
    }
  }
  if (phone === null && folded.replaceAll(' ', '').length < 2) {
    return { error: 'query_too_short', head: [], tail: [], partial: false };
  }
  const inPhone = (r: Row): boolean => phone !== null && r.phone.startsWith(phone);
  const head = rows
    .filter(inPhone)
    .sort((a, b) => bytes(a.phone, b.phone))
    .map((r) => r.id);
  const terms = digitsOnly === null ? [...new Set(folded.split(' '))] : [digitsOnly];
  const starts = (r: Row, v: number): boolean => fieldOf(r, texts[v] ?? '') !== -1;
  for (let v = 0; v < texts.length; v += 1) {
    const text = texts[v] ?? '';
    for (let f = 0; f < 4; f += 1) {
      head.push(
        ...rows
          .filter((r) => !inPhone(r) && fieldOf(r, text) === f && (v === 0 || !starts(r, 0)))
          .sort((a, b) => bytes(keyOf(a, f), keyOf(b, f)) || bytes(a.id, b.id))
          .map((r) => r.id),
      );
    }
  }
  const tail = rows
    .filter(
      (r) =>
        !inPhone(r) &&
        texts.every((_, v) => !starts(r, v)) &&
        terms.every((x) => r.text.includes(x)),
    )
    .sort((a, b) => bytes(b.created, a.created) || bytes(a.id, b.id))
    .map((r) => r.id);
  // The keys the search asks the index for: of every word of 3 or more characters the pieces of 3 that cover
  // it, at most 8, the longest words first.
  const grams = terms
    .flatMap((x) => {
      const chars = [...x];
      const out: { t: string; i: number; g: string }[] = [];
      for (let i = 1; i <= chars.length - 2; i += 1) {
        if ((i - 1) % 3 === 0 || i === chars.length - 2) {
          out.push({ t: x, i, g: chars.slice(i - 1, i + 2).join('') });
        }
      }
      return out;
    })
    .sort((a, b) => [...b.t].length - [...a.t].length || bytes(a.t, b.t) || a.i - b.i)
    .slice(0, 8)
    .map((x) => x.g);
  if (grams.length === 0) return { head, tail: [], partial: true };
  const candidates = rows.filter((r) => grams.every((g) => r.text.includes(g))).length;
  return { head, tail, partial: candidates > SEARCH_CANDIDATE_BUDGET };
}

async function run(q: string, limit: number): Promise<{ ids: string[]; partial: boolean[] }> {
  const ids: string[] = [];
  const partial: boolean[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 2000; guard += 1) {
    const page = await searchContacts(db, asActor(team.owner.userId, team.agencyId), {
      q,
      limit,
      ...(cursor === undefined ? {} : { cursor }),
    });
    expect(page.items.length).toBeLessThanOrEqual(limit);
    ids.push(...page.items.map((c) => c.id));
    partial.push(page.partial);
    if (page.nextCursor === null) return { ids, partial };
    cursor = page.nextCursor;
  }
  throw new Error('the search did not end');
}

beforeAll(async () => {
  t = await createTenancyTestDatabase();
  dbs.push(t);
  db = await createDatabase(
    { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
    { max: 4 },
  );
  team = await makeTeam(db, t.ownerUrl, 'oracle');
  other = await makeTeam(db, t.ownerUrl, 'oracle-other');
  // A fixed pseudo-random fixture (the same contacts on every run).
  let state = 20261216;
  const next = (n: number): number => {
    state = (state * 1103515245 + 12345) % 2147483648;
    // The high bits: the low bits of this generator repeat after a few draws.
    return Math.floor(state / 65536) % n;
  };
  const pick = <T>(list: readonly T[]): T => list[next(list.length)] as T;
  const made = Array.from({ length: 5200 }, (_, n) => {
    const first = next(10) === 0 ? null : pick(FIRSTS);
    const last = next(8) === 0 ? null : pick(LASTS);
    const company =
      next(4) === 0 ? null : `${pick(COMPANIES)}${next(3) === 0 ? ` ${next(60)}` : ''}`;
    const email =
      next(5) === 0
        ? null
        : `${fold(first ?? 'info').replace(/[^a-z]/g, '') || 'x'}.${n}@${pick(DOMAINS)}`;
    return {
      phone: `+1${AREAS[n % 4] ?? '212'}555${String(n).padStart(4, '0')}`,
      first,
      last,
      company,
      email,
      // A third share one instant (order must then come from the id alone); the rest are a second apart.
      created:
        n % 3 === 0 ? '2026-01-01T00:00:00Z' : new Date(1_780_000_000_000 - n * 1000).toISOString(),
      // 200 of them are deleted and must never be found.
      deleted: n >= 5000,
    };
  });
  const inserted = await withClient(t.ownerUrl, async (c) => {
    const r = await c.query<{ id: string; phone_e164: string; created: string; deleted: boolean }>(
      `insert into contacts (agency_id, phone_e164, first_name, last_name, company, email, source, created_by,
                             created_at, updated_at, deleted_at)
       select $1, x.phone, x.first, x.last, x.company, x.email, 'import', $2, x.created::timestamptz,
              x.created::timestamptz, case when x.deleted then now() end
         from jsonb_to_recordset($3::jsonb)
              as x(phone text, first text, last text, company text, email text, created text, deleted boolean)
       returning id, phone_e164,
                 to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created,
                 deleted_at is not null as deleted`,
      [team.agencyId, team.owner.userId, JSON.stringify(made)],
    );
    // Another agency holds the very same contacts: none of them may ever appear.
    await c.query(
      `insert into contacts (agency_id, phone_e164, first_name, last_name, company, email, source, created_by)
       select $1, phone_e164, first_name, last_name, company, email, 'import', $2
         from contacts where agency_id = $3 and deleted_at is null`,
      [other.agencyId, other.owner.userId, team.agencyId],
    );
    await c.query('vacuum analyze contacts');
    return r.rows;
  });
  const byPhone = new Map(made.map((m) => [m.phone, m]));
  rows = inserted
    .filter((r) => !r.deleted)
    .map((r) => {
      const m = byPhone.get(r.phone_e164);
      if (m === undefined) throw new Error('fixture mismatch');
      const f = (v: string | null): string | null => (v === null ? null : fold(v));
      return {
        id: r.id,
        phone: r.phone_e164,
        first: m.first,
        last: m.last,
        company: m.company,
        email: m.email,
        created: r.created,
        name: fold(`${m.first ?? ''} ${m.last ?? ''}`.trim()),
        lastF: f(m.last),
        companyF: f(m.company),
        emailF: f(m.email),
        text: `${f(m.first) ?? ''} ${f(m.last) ?? ''}\u001f${f(m.company) ?? ''}\u001f${f(m.email) ?? ''}`,
      };
    });
  expect(rows).toHaveLength(5000);
}, 300_000);

afterAll(async () => {
  await db.close();
  await cleanupTestResources(dbs, []);
});

/** A query built from what a contact really holds, so that most queries match something. */
const queryArb = fc
  .record({
    row: fc.nat(4999),
    kind: fc.constantFrom(
      'name-prefix', 'last-prefix', 'company-prefix', 'email-prefix', 'inside', 'two-words',
      'reversed', 'phone', 'phone-short', 'full-name', 'short', 'nothing', 'many-words', 'common',
    ), // prettier-ignore
    a: fc.nat(40),
    b: fc.integer({ min: 1, max: 12 }),
    style: fc.constantFrom('as-is', 'upper', 'folded', 'padded'),
    limit: fc.constantFrom(13, 50, 100),
  })
  .map(({ row, kind, a, b, style, limit }) => {
    const r = rows[row] as Row;
    const cut = (v: string | null, from: number, len: number): string =>
      [...(v ?? 'ann')].slice(from, from + len).join('');
    const word = (v: string | null): string => (v ?? 'smith').split(/\s+/)[0] ?? 'smith';
    let q: string;
    switch (kind) {
      case 'name-prefix': q = cut(`${r.first ?? ''} ${r.last ?? ''}`.trim(), 0, b); break;
      case 'last-prefix': q = cut(r.last, 0, b); break;
      case 'company-prefix': q = cut(r.company, 0, b + 4); break;
      case 'email-prefix': q = cut(r.email, 0, b + 2); break;
      case 'inside': q = cut(r.text.replaceAll('\u001f', ' '), a, b + 2); break;
      case 'two-words': q = `${cut(r.last, 1, 4)} ${cut(r.company, 2, 5)}`; break;
      case 'reversed': q = `${word(r.last)} ${word(r.first)}`; break;
      case 'phone': q = r.phone.slice(2, 5 + (a % 8)); break;
      case 'phone-short': q = `(${r.phone.slice(2, 5)}) ${r.phone.slice(5, 5 + (a % 3))}`; break;
      case 'full-name': q = `${r.first ?? ''} ${r.last ?? ''}`; break;
      case 'short': q = cut(r.last, a % 3, 1 + (b % 2)); break;
      case 'nothing': q = `zq${cut(r.last, 0, 3)}xv`; break;
      case 'many-words': q = Array.from({ length: 3 + (a % 5) }, (_, i) => cut(r.text, i * 2, 3)).join(' '); break;
      default: q = ['com', 'example', 'roofing', 'ann', 'test', 'smith', 'ex ex ex ex ex ex', '- -', '. . . . .'][a % 9] ?? 'com';
    } // prettier-ignore
    q = q.replaceAll('\u001f', ' ');
    if (style === 'upper') q = q.toUpperCase();
    if (style === 'folded') q = fold(q);
    if (style === 'padded') q = `  ${q.replace(/ /g, '   ')}  `;
    return { q, limit };
  })
  .filter(({ q }) => q.trim() !== '' && q.length <= 200);

describe('oracle: the search against a naive reference on 5,000 contacts', () => {
  it('240 generated queries: parts 0 and 1 equal the reference exactly; part 2 equals it unless partial, and is then a correct subset; partial is as defined', async () => {
    const tally = {
      queries: 0,
      errors: 0,
      partial: 0,
      complete: 0,
      returned: 0,
      strictCases: 0,
      strictHeld: 0,
    };
    await fc.assert(
      fc.asyncProperty(queryArb, async ({ q, limit }) => {
        const want = reference(q);
        tally.queries += 1;
        if (want.error !== undefined) {
          tally.errors += 1;
          const failure: unknown = await run(q, limit).catch((error: unknown) => error);
          expect(failure, q).toBeInstanceOf(DomainError);
          expect((failure as DomainError).code, q).toBe(want.error);
          return;
        }
        const got = await run(q, limit);
        tally.returned += got.ids.length;
        // The flag reads the same on every page, and is what the definition says.
        expect(new Set(got.partial).size, q).toBe(1);
        expect(got.partial[0], `partial of ${JSON.stringify(q)}`).toBe(want.partial);
        expect(new Set(got.ids).size, q).toBe(got.ids.length);
        expect(
          got.ids.slice(0, want.head.length),
          `exact and prefix part of ${JSON.stringify(q)}`,
        ).toEqual(want.head);
        const tail = got.ids.slice(want.head.length);
        if (!want.partial) {
          tally.complete += 1;
          expect(tail, `inside-word part of ${JSON.stringify(q)}`).toEqual(want.tail);
        } else {
          tally.partial += 1;
          // Best effort: nothing wrong, nothing twice, in the reference's order, within the budget.
          const position = new Map(want.tail.map((id, i) => [id, i]));
          const places = tail.map((id) => position.get(id));
          expect(
            places.every((p) => p !== undefined),
            q,
          ).toBe(true);
          expect(places, q).toEqual([...places].sort((x, y) => (x ?? 0) - (y ?? 0)));
          expect(tail.length, q).toBeLessThanOrEqual(SEARCH_CANDIDATE_BUDGET + 1);
        }
        // The stricter reading: when fewer contacts than the budget match at all, the answer is complete.
        if (want.head.length + want.tail.length < SEARCH_CANDIDATE_BUDGET && want.tail.length > 0) {
          tally.strictCases += 1;
          if (!got.partial[0]) tally.strictHeld += 1;
        }
      }),
      { numRuns: 240, seed: 20261216, endOnFailure: true },
    );
    expect(tally.queries).toBeGreaterThanOrEqual(200);
    // The generator must exercise both outcomes, or the test proves little.
    expect(tally.partial).toBeGreaterThan(10);
    expect(tally.complete).toBeGreaterThan(60);
    expect(tally.returned).toBeGreaterThan(5000);
    // On this fixture the stricter reading holds in every case that tests it (it could fail only when
    // contacts that hold every key but not every word push the candidates over the budget).
    expect(tally.strictCases).toBeGreaterThan(30);
    expect(tally.strictHeld).toBe(tally.strictCases);
    if (process.env.CONTACT_SEARCH_REPORT !== undefined) {
      const { appendFile } = await import('node:fs/promises');
      await appendFile(process.env.CONTACT_SEARCH_REPORT, `oracle ${JSON.stringify(tally)}\n`);
    }
  }, 600_000);

  it('a page size of 1 walks the same sequence as a page size of 100', async () => {
    for (const q of ['smythe', 'hopp', 'ovelac', '212555000']) {
      const want = reference(q);
      const one = await run(q, 1);
      expect(one.ids, q).toEqual((await run(q, 100)).ids);
      expect(one.ids, q).toEqual([...want.head, ...want.tail]);
      expect(one.ids.length, q).toBeGreaterThan(0);
    }
  }, 300_000);

  it('never returns a deleted contact or another agency’s, for a word every contact holds', async () => {
    const live = new Set(rows.map((r) => r.id));
    for (const q of ['smith', 'roofing', 'ann', '212', 'example']) {
      const got = await run(q, 100);
      expect(
        got.ids.every((id) => live.has(id)),
        q,
      ).toBe(true);
    }
  }, 120_000);
});
