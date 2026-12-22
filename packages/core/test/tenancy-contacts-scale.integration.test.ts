import { appendFile } from 'node:fs/promises';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  contacts,
  createContact,
  createDatabase,
  listContacts,
  searchContacts,
  type Database,
  type TenantClient,
} from '../src';
import {
  cleanupTestResources,
  createTenancyTestDatabase,
  type TenancyTestDatabase,
} from '../src/testing';
import { asActor, makeTeam, makeUser, withClient, type Team } from './helpers';

/**
 * What a search costs on an agency of 200,000 contacts with skewed data, measured two ways:
 *   - time: every query of an adversarial set, 20 runs each, p95 under the budget;
 *   - work, which does not depend on the machine: no sequential scan, a bounded number of contacts fetched
 *     and of buffers touched, read from the statistics counters and EXPLAIN (ANALYZE, BUFFERS).
 * And that one agency's search does the same work whatever another agency holds.
 *
 * The data: 120,000 ordinary contacts (8 first names, 6 last names of which "Smith", 5,000 companies named
 * "Company N", an address at example.test each) and 80,000 skewed ones (first name "Roofingco", one of 50
 * companies "Sunrise Roofing N"); 70,000 of the skewed ones share one created_at.
 */

/** Per query, in CI and locally. Local numbers are expected to be at most half of it (see the report). */
const BUDGET_MS = 200;
const RUNS = 20;
/** No search may fetch more contacts than this: 2,001 candidates, 2,000 scanned prefix rows and two pages. */
const MAX_FETCHED = 4_300;
/**
 * Nor read more index entries: what it fetches, plus the entries of the shards it probed for candidates (a
 * probe reads one shard's entries for a key whole: 1/64 of the agency's contacts that hold it, 3,125 here).
 */
const MAX_ENTRIES = 12_000;
/** Nor touch more buffers (8 kB pages, counted every time they are touched). Measured: up to about 4,000. */
const MAX_BUFFERS = 9_000;
const CONCURRENT_BUDGET_MS = process.env.CI === undefined ? 1_500 : 3_000;

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;
let big: Team;
let small: Team;
let neighbour: Team;
let client: pg.Client;

const report = async (line: string): Promise<void> => {
  if (process.env.CONTACT_SEARCH_REPORT !== undefined) {
    await appendFile(process.env.CONTACT_SEARCH_REPORT, `${line}\n`);
  }
};

/** `count` contacts for `team`, numbered from `from`; the last `skewed` of them are the skewed kind. */
async function seed(team: Team, from: number, count: number, skewedFrom: number): Promise<void> {
  await withClient(t.ownerUrl, (c) =>
    c.query(
      `insert into contacts (agency_id, phone_e164, first_name, last_name, company, email, source, created_by,
                             created_at, updated_at)
       select $1, '+1212' || (220 + n / 10000)::text || lpad((n % 10000)::text, 4, '0'),
              case when n >= $5 then 'Roofingco'
                   else (array['Ann','Annabel','Bob','Carla','Dmitri','Eve','Farid','Gus'])[1 + n % 8] end,
              (array['Smith','Jones','Okafor','Li','Garcia','Novak'])[1 + n % 6] || (n % 977)::text,
              case when n >= $5 then 'Sunrise Roofing ' || (n % 50) else 'Company ' || (n % 5000) end,
              'user' || n || '@example.test', 'import', $2,
              case when n >= $5 + 10000 then timestamptz '2026-01-01T00:00:00Z'
                   else timestamptz '2026-06-01T00:00:00Z' - make_interval(secs => n) end,
              clock_timestamp()
         from generate_series($3::int, $3::int + $4::int - 1) n`,
      [team.agencyId, team.owner.userId, from, count, skewedFrom],
    ),
  );
}

interface Measure {
  n: number;
  partial: boolean | null;
  seqScans: number;
  seqRows: number;
  fetched: number;
  entries: number;
  buffers: number;
}

/** In an open transaction of `team`'s owner on `client`. */
async function asOwner<T>(team: Team, fn: () => Promise<T>): Promise<T> {
  await client.query('begin');
  try {
    await client.query(
      "select set_config('app.agency_id', $1, true), set_config('app.user_id', $2, true)",
      [team.agencyId, team.owner.userId],
    );
    return await fn();
  } finally {
    await client.query('rollback');
  }
}

const CALL = 'select items, next_cursor, partial from app_contact_search($1, $2::jsonb, $3)';
interface Result {
  items: { id: string; created_at: string }[];
  next_cursor: unknown;
  partial: boolean;
}

/** One call, or null when the function refuses the query (the refusal is what is measured then). */
async function call(q: string, after: unknown = null, limit = 50): Promise<Result | null> {
  await client.query('savepoint s');
  try {
    const r = await client.query<Result>(CALL, [
      q,
      after === null ? null : JSON.stringify(after),
      limit,
    ]);
    return r.rows[0] ?? null;
  } catch (error) {
    await client.query('rollback to savepoint s');
    if ((error as { code?: string }).code === 'TT001') return null;
    throw error;
  }
}

// For the table: sequential scans, rows they read, and rows fetched through bitmap scans. For its indexes:
// entries read (every kind of index scan) and rows fetched through plain index scans.
const COUNTERS = `select pg_stat_get_xact_numscans('contacts'::regclass)::int as seq,
                         pg_stat_get_xact_tuples_returned('contacts'::regclass)::int as seq_rows,
                         (pg_stat_get_xact_tuples_fetched('contacts'::regclass)
                          + (select coalesce(sum(pg_stat_get_xact_tuples_fetched(indexrelid)), 0)
                               from pg_index where indrelid = 'contacts'::regclass))::int as fetched,
                         (select coalesce(sum(pg_stat_get_xact_tuples_returned(indexrelid)), 0)
                            from pg_index where indrelid = 'contacts'::regclass)::int as entries`;

/** The work of one call, in the current transaction: counters before and after, and the buffers of EXPLAIN. */
async function work(q: string, after: unknown = null): Promise<Measure> {
  const first = await call(q, after);
  type C = { seq: number; seq_rows: number; fetched: number; entries: number };
  const before = (await client.query<C>(COUNTERS)).rows[0] as C;
  await call(q, after);
  const now = (await client.query<C>(COUNTERS)).rows[0] as C;
  // The lowest of three: loading catalog entries into the session's cache also counts as buffers, and DDL
  // anywhere in the cluster (other test files) empties that cache at any moment. That only ever adds; work
  // the query itself does is there in every run.
  let buffers = 0;
  if (first !== null) {
    const counts: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const plan = await client.query<{ 'QUERY PLAN': { Plan: Record<string, number> }[] }>(
        `explain (analyze, buffers, format json) ${CALL}`,
        [q, after === null ? null : JSON.stringify(after), 50],
      );
      const top = plan.rows[0]?.['QUERY PLAN'][0]?.Plan ?? {};
      counts.push((top['Shared Hit Blocks'] ?? 0) + (top['Shared Read Blocks'] ?? 0));
    }
    buffers = Math.min(...counts);
  }
  return {
    n: first?.items.length ?? 0,
    partial: first?.partial ?? null,
    seqScans: now.seq - before.seq,
    seqRows: now.seq_rows - before.seq_rows,
    fetched: now.fetched - before.fetched,
    entries: now.entries - before.entries,
    buffers,
  };
}

async function times(q: string, after: unknown = null): Promise<number[]> {
  await call(q, after); // warm-up: the first call in a session also loads the catalog
  const ms: number[] = [];
  for (let i = 0; i < RUNS; i += 1) {
    const t0 = performance.now();
    await call(q, after);
    ms.push(performance.now() - t0);
  }
  return ms.sort((a, b) => a - b);
}
const pct = (sorted: number[], p: number): number =>
  sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] ?? 0;

beforeAll(async () => {
  t = await createTenancyTestDatabase();
  dbs.push(t);
  db = await createDatabase(
    { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
    { max: 10 },
  );
  big = await makeTeam(db, t.ownerUrl, 'scale-big');
  small = await makeTeam(db, t.ownerUrl, 'scale-small');
  neighbour = await makeTeam(db, t.ownerUrl, 'scale-neighbour');
  await seed(big, 1, 200_000, 120_001);
  // The small agency: 3,000 contacts of the same two kinds, in another number range.
  await seed(small, 300_001, 3_000, 302_001);
  // VACUUM also merges the pending list of the key index, so every key is in the main structure.
  await withClient(t.ownerUrl, (c) => c.query('vacuum analyze contacts'));
  client = new pg.Client({ connectionString: t.appUrl });
  await client.connect();
}, 900_000);

afterAll(async () => {
  await client.end();
  await db.close();
  await cleanupTestResources(dbs, []);
});

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  Filter?: string;
  Plans?: PlanNode[];
}

function nodes(plan: PlanNode): PlanNode[] {
  return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
}

/** The statements `fn` sends, planned (EXPLAIN FORMAT JSON) in the same tenant transaction. */
async function plansFor(
  agency: Team,
  fn: (client: TenantClient) => Promise<unknown>,
): Promise<PlanNode[][]> {
  return db.withTenant(agency.agencyId, agency.owner.userId, async (client) => {
    const seen: { text: string; values: unknown[] }[] = [];
    const recording: TenantClient = {
      agencyId: client.agencyId,
      userId: client.userId,
      role: client.role,
      query: (text, values) => {
        seen.push({ text, values: [...(values ?? [])] });
        return client.query(text, values);
      },
    };
    await fn(recording);
    const out: PlanNode[][] = [];
    for (const s of seen) {
      const { rows } = await client.query<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
        `explain (format json) ${s.text}`,
        s.values,
      );
      const root = rows[0]?.['QUERY PLAN'][0]?.Plan;
      if (root === undefined) throw new Error('EXPLAIN returned no plan');
      out.push(nodes(root));
    }
    return out;
  });
}

const SCAN_TYPES = new Set(['Index Scan', 'Index Only Scan', 'Bitmap Heap Scan']);

/** Every node on contacts is an index scan, or a bitmap heap scan fed by a bitmap index scan; no seq scan. */
function expectOnlyIndexScans(all: PlanNode[], indexNames: string[]): void {
  expect(
    all.filter((n) => n['Node Type'] === 'Seq Scan'),
    'sequential scan',
  ).toEqual([]);
  // A ModifyTable node (DELETE) names the table but reads nothing itself; its scan is the node below.
  const onContacts = all.filter(
    (n) => n['Relation Name'] === 'contacts' && n['Node Type'] !== 'ModifyTable',
  );
  expect(onContacts.length).toBeGreaterThan(0);
  for (const n of onContacts) {
    expect(SCAN_TYPES.has(n['Node Type']), `${n['Node Type']} on contacts`).toBe(true);
  }
  const used = all
    .filter((n) => /Index/.test(n['Node Type']))
    .map((n) => n['Index Name'])
    .filter((n): n is string => n !== undefined);
  for (const name of indexNames) expect(used, `plan uses ${name}`).toContain(name);
  // A bitmap heap scan must be fed by a bitmap index scan.
  if (onContacts.some((n) => n['Node Type'] === 'Bitmap Heap Scan')) {
    expect(all.some((n) => n['Node Type'] === 'Bitmap Index Scan')).toBe(true);
  }
}

/** The plan nodes of `sql` as the migration owner (EXPLAIN, not executed). */
async function ownerPlan(sql: string): Promise<PlanNode[]> {
  return withClient(t.ownerUrl, async (c) => {
    const { rows } = await c.query<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
      `explain (format json) ${sql}`,
    );
    const root = rows[0]?.['QUERY PLAN'][0]?.Plan;
    if (root === undefined) throw new Error('EXPLAIN returned no plan');
    return nodes(root);
  });
}

const lit = (value: string): string => `'${value.replace(/'/g, "''")}'`;

/** The median of five runs after one warm-up. */
async function median(label: string, run: () => Promise<number>): Promise<number> {
  await run();
  const all: number[] = [];
  for (let i = 0; i < 5; i += 1) all.push(await run());
  const sorted = [...all].sort((a, b) => a - b);
  await report(
    `listing | ${label} | median ${(sorted[2] ?? 0).toFixed(1)} ms | max ${(sorted[4] ?? 0).toFixed(1)} ms`,
  );
  return sorted[2] ?? Number.POSITIVE_INFINITY;
}

/** The plain-listing statement for a first page or a page after `cursor`, planned as tt_app. */
const listing =
  (cursor?: string, limit = 50) =>
  (client: TenantClient) =>
    contacts.list(client, big.agencyId, cursor, limit);

const BIG = 200_000;
const SMALL = 3_000;

describe('K6: the plain listing uses the keyset index, in the plan and in time', () => {
  const actor = () => asActor(big.owner.userId, big.agencyId);

  it('seeded the volumes this suite claims', async () => {
    const counts = await withClient(t.ownerUrl, (c) =>
      c.query<{ agency_id: string; n: number }>(
        'select agency_id, count(*)::int as n from contacts group by 1',
      ),
    );
    expect(Object.fromEntries(counts.rows.map((r) => [r.agency_id, r.n]))).toEqual({
      [big.agencyId]: BIG,
      [small.agencyId]: SMALL,
    });
  });

  it('the first page and a page deep into the list: index scan only, keyset in the Index Cond', async () => {
    const first = (await plansFor(big, listing()))[0] as PlanNode[];
    expectOnlyIndexScans(first, ['contacts_agency_created_idx']);
    let cursor: string | undefined;
    for (let i = 0; i < 10; i += 1) {
      const page = await listContacts(db, actor(), { limit: 100, ...(cursor ? { cursor } : {}) });
      cursor = page.nextCursor ?? undefined;
    }
    expect(cursor).toBeDefined();
    const deep = (await plansFor(big, listing(cursor, 100)))[0] as PlanNode[];
    expectOnlyIndexScans(deep, ['contacts_agency_created_idx']);
    const scan = deep.find((n) => n['Index Name'] === 'contacts_agency_created_idx');
    // The comparison that skips the rows already shown is an index condition, not a filter on rows read.
    expect(scan?.['Index Cond']).toMatch(/created_at.*<.*ROW|ROW\(created_at, id\) </);
    expect(scan?.Filter ?? '').not.toMatch(/created_at/);
    for (const [label, c] of [
      ['first page', undefined],
      ['deep page', cursor],
    ] as const) {
      const ms = await median(`list ${label}`, async () => {
        const started = performance.now();
        await listContacts(db, actor(), { limit: 100, ...(c ? { cursor: c } : {}) });
        return performance.now() - started;
      });
      expect(ms, label).toBeLessThan(BUDGET_MS);
    }
  });

  it('the other agency, with 3,000 contacts, is searched and paged in isolation from the big one', async () => {
    const other = asActor(small.owner.userId, small.agencyId);
    const first = await listContacts(db, other, { limit: 100 });
    expect(first.items).toHaveLength(100);
    const phones = new Set(first.items.map((c) => c.phone));
    expect(phones.size).toBe(100);
    const ids = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await listContacts(db, other, { limit: 100, ...(cursor ? { cursor } : {}) });
      for (const c of page.items) ids.add(c.id);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(ids.size).toBe(SMALL);
  });
});

/** [what it is, the query]. Every one the brief names, and what was slow or unbounded before. */
const ADVERSARIAL: [string, string][] = [
  ['80,000 first names and company prefix', 'roofingco'],
  ['prefix of 80,000 names; inside 80,000 companies', 'roofing'],
  ['company prefix with a short word', 'company 49'],
  ['two digits: too short for the key index', '49'],
  ['first-name prefix, 30,000 contacts', 'ann'],
  ['prefix of 120,000 companies', 'com'],
  ['one short word repeated', 'ex ex ex ex ex'],
  ['punctuation only', '- -'],
  ['punctuation only, five times', '. . . . .'],
  ['one letter (refused: query_too_short)', 'a'],
  ['two one-letter words', 'a b'],
  ['last-name prefix, 33,000 contacts', 'smith'],
  ['phone prefix, 10,000 numbers', '212225'],
  ['phone, the whole number', '(212) 225-0042'],
  ['email prefix', 'user1999'],
  ['email, the whole address', 'user150000@example.test'],
  ['inside every address: 200,000 matches', 'example'],
  ['inside every address, with the dot', 'example.test'],
  ['inside 80,000 names, 70,000 with one created_at', 'oofingco'],
  ['two words, any order: 5,000 matches', 'smith ann'],
  ['three words, company prefix', 'sunrise roofing 4'],
  ['nothing matches', 'zzzqqqxxx'],
  ['nothing matches, every key exists', 'roofingco zzz company'],
  ['one rare value', 'user199999'],
  ['100 characters', 'roofingco '.repeat(10).trim()],
  ['200 characters', 'roofingco '.repeat(20).trim()],
  [
    '200 characters, 50 distinct words, every index key exists',
    [
      'roofingco sunrise roofing company example',
      ...Array.from({ length: 50 }, (_, i) => `${'abcdefghij'[i % 10]}${'klmno'[i % 5]}`),
    ]
      .join(' ')
      .slice(0, 200),
  ],
  [
    '40 words that all occur in the skewed contacts',
    ['roofingco', 'sunrise', 'roofing', 'example', 'test', 'user']
      .flatMap((w) =>
        Array.from({ length: w.length - 2 }, (_, i) => w.slice(i, i + 3) + ' ' + w.slice(0, i + 3)),
      )
      .join(' ')
      .slice(0, 200)
      .trim(),
  ],
  ['seven digits: phone, text and inside', '2122250'],
  ['ten punctuated digits: two text queries', '212-225-0042'],
];

describe('scale: 200,000 contacts in one agency', () => {
  it('every adversarial query: p95 under the budget, no sequential scan, bounded contacts fetched, index entries and buffers', async () => {
    await report(
      `scale | query | n | partial | p50 ms | p95 ms | max ms | contacts fetched | index entries read | buffers`,
    );
    for (const [what, q] of ADVERSARIAL) {
      const { ms, w } = await asOwner(big, async () => ({ ms: await times(q), w: await work(q) }));
      const [p50, p95, max] = [pct(ms, 0.5), pct(ms, 0.95), ms.at(-1) ?? 0];
      await report(
        `scale | ${q.slice(0, 30)} (${what}) | ${w.n} | ${String(w.partial)} | ${p50.toFixed(1)} | ${p95.toFixed(1)} | ${max.toFixed(1)} | ${w.fetched} | ${w.entries} | ${w.buffers}`,
      );
      expect(p95, `p95 of ${q}`).toBeLessThan(BUDGET_MS);
      // A single slow run in CI (a pause of the machine) is not a property of the search.
      if (process.env.CI === undefined) expect(max, `max of ${q}`).toBeLessThan(BUDGET_MS);
      expect(w.seqScans, `sequential scans of ${q}`).toBe(0);
      expect(w.seqRows, `rows read by sequential scans of ${q}`).toBe(0);
      expect(w.fetched, `contacts fetched by ${q}`).toBeLessThanOrEqual(MAX_FETCHED);
      expect(w.entries, `index entries read by ${q}`).toBeLessThanOrEqual(MAX_ENTRIES);
      expect(w.buffers, `buffers of ${q}`).toBeLessThanOrEqual(MAX_BUFFERS);
    }
  }, 600_000);

  it('the flags of the adversarial set are what the design says', async () => {
    const flags = await asOwner(big, async () => {
      const out: Record<string, [number, boolean] | null> = {};
      for (const q of ['roofingco', '49', 'ex ex ex ex ex', '- -', '. . . . .', 'a', 'a b', '212225', 'user1999', 'zzzqqqxxx', 'user199999', 'example']) {
        const r = await call(q);
        out[q] = r === null ? null : [r.items.length, r.partial];
      } // prettier-ignore
      return out;
    });
    expect(flags).toEqual({
      roofingco: [50, true], // 80,000 start with it (complete); inside words was cut short
      '49': [0, true], // nothing starts with "49"; too short to look inside words
      'ex ex ex ex ex': [0, true],
      '- -': [0, true],
      '. . . . .': [0, true],
      a: null, // refused, as before: query_too_short
      'a b': [0, true],
      '212225': [50, false], // 10,000 numbers start with it; "212225" inside a word: none, looked at fully
      user1999: [50, false], // complete: the first 50 of the 111 addresses that start with it
      zzzqqqxxx: [0, false],
      user199999: [1, false],
      example: [50, true],
    });
  }, 120_000);

  it('deep pages cost the same as the first: a prefix result, and a result that shares one created_at', async () => {
    for (const q of ['roofingco', 'oofingco', 'com', 'smith', '212225']) {
      const seen: string[] = [];
      const again: string[] = [];
      await asOwner(big, async () => {
        let after: unknown = null;
        for (let page = 1; page <= 6; page += 1) {
          const t0 = performance.now();
          const r = await call(q, after);
          const ms = performance.now() - t0;
          if (r === null) throw new Error('refused');
          expect(ms, `page ${page} of ${q}`).toBeLessThan(BUDGET_MS);
          expect(r.items).toHaveLength(50);
          seen.push(...r.items.map((i) => i.id));
          const w = await work(q, after);
          expect([w.seqScans, w.seqRows], `page ${page} of ${q}`).toEqual([0, 0]);
          expect(w.fetched, `page ${page} of ${q}`).toBeLessThanOrEqual(MAX_FETCHED);
          expect(w.entries, `page ${page} of ${q}`).toBeLessThanOrEqual(MAX_ENTRIES);
          expect(w.buffers, `page ${page} of ${q}`).toBeLessThanOrEqual(MAX_BUFFERS);
          again.push(...((await call(q, after))?.items.map((i) => i.id) ?? []));
          after = r.next_cursor;
          expect(after).not.toBeNull();
        }
      });
      // Every contact once, and the same sequence when asked again (ties on created_at are broken by id).
      expect(new Set(seen).size, q).toBe(300);
      expect(again, q).toEqual(seen);
    }
  }, 300_000);

  it('50 concurrent broad searches finish within the budget (1.5 s locally, 3 s in CI)', async () => {
    const broad = [
      'roofingco',
      'roofing',
      'com',
      'example',
      'smith',
      'ann',
      'oofingco',
      'company 49',
      'user',
      'sunrise',
    ];
    const actor = asActor(big.owner.userId, big.agencyId);
    await Promise.all(broad.map((q) => searchContacts(db, actor, { q }))); // open the pool's connections
    const t0 = performance.now();
    const pages = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        searchContacts(db, actor, { q: broad[i % broad.length] ?? 'com' }),
      ),
    );
    const total = performance.now() - t0;
    await report(`concurrency | 50 broad searches, pool of 10 | ${total.toFixed(0)} ms in total`);
    expect(pages.every((p) => p.items.length === 50)).toBe(true);
    expect(total).toBeLessThan(CONCURRENT_BUDGET_MS);
  }, 120_000);

  it('cross-tenant: an agency’s search fetches the same contacts and touches the same number of buffers whether or not another agency holds 50,000 matching contacts', async () => {
    const terms = [
      'roofingco',
      'roofing',
      'oofing',
      'sunrise roofing 4',
      'smith',
      'mith1',
      'user30',
      '212250',
      'zzzqqqxxx',
    ];
    const measure = (): Promise<Record<string, Measure>> =>
      asOwner(small, async () => {
        const out: Record<string, Measure> = {};
        for (const q of terms) {
          await call(q); // warm
          out[q] = await work(q);
        }
        return out;
      });
    const before = await measure();
    // The neighbour gets 50,000 contacts that match every term: all "Roofingco", "Sunrise Roofing N", "SmithN".
    await withClient(t.ownerUrl, async (c) => {
      await c.query(
        `insert into contacts (agency_id, phone_e164, first_name, last_name, company, email, source, created_by)
         select $1, '+1212' || (260 + n / 10000)::text || lpad((n % 10000)::text, 4, '0'), 'Roofingco',
                'Smith' || (n % 977), 'Sunrise Roofing ' || (n % 50), 'user30' || n || '@example.test', 'import', $2
           from generate_series(1, 50000) n`,
        [neighbour.agencyId, neighbour.owner.userId],
      );
      // Merge the pending list of the key index and refresh the statistics: the state a database settles in.
      await c.query('vacuum analyze contacts');
    });
    const after = await measure();
    for (const q of terms) {
      await report(
        `cross-tenant | ${q} | before ${JSON.stringify(before[q])} | after ${JSON.stringify(after[q])}`,
      );
    }
    expect(after).toEqual(before);
    // And the neighbour's contacts are really there and really match.
    const theirs = await asOwner(neighbour, () => call('roofingco'));
    expect([theirs?.items.length, theirs?.partial]).toEqual([50, true]);
    expect(before.roofingco?.n).toBe(50);
  }, 600_000);
});

describe('K1: the phone index', () => {
  it('the unique phone index serves equality, prefix and the duplicate check; there is no second phone index', async () => {
    const eq = await ownerPlan(
      `select id from contacts where agency_id = ${lit(big.agencyId)}::uuid and phone_e164 = '+12125550123' and deleted_at is null`,
    );
    expectOnlyIndexScans(eq, ['contacts_agency_phone_key']);
    const like = await ownerPlan(
      `select id from contacts where agency_id = ${lit(big.agencyId)}::uuid and phone_e164 like '+1212555%' and deleted_at is null`,
    );
    expectOnlyIndexScans(like, ['contacts_agency_phone_key']);
    const defs = await withClient(t.ownerUrl, (c) =>
      c.query<{ indexname: string }>(
        "select indexname from pg_indexes where tablename = 'contacts' and indexdef ~ 'phone_e164'",
      ),
    );
    expect(defs.rows.map((r) => r.indexname)).toEqual(['contacts_agency_phone_key']);
  });
});

describe('M2a: pagination walks every row exactly once, with inserts happening meanwhile', () => {
  it('visits each of the 200,000 contacts once and none twice while new contacts are being created', async () => {
    const before = await withClient(
      t.ownerUrl,
      async (c) =>
        new Set(
          (
            await c.query<{ id: string }>('select id from contacts where agency_id = $1', [
              big.agencyId,
            ])
          ).rows.map((r) => r.id),
        ),
    );
    expect(before.size).toBe(BIG);
    const actor = asActor(big.owner.userId, big.agencyId);
    const added = new Set<string>();
    let stop = false;
    const inserter = (async () => {
      let n = 0;
      while (!stop) {
        const phone = `+1999${String(5000000 + n).slice(0, 7)}`;
        n += 1;
        try {
          added.add((await createContact(db, actor, { phone, firstName: 'Concurrent' })).id);
        } catch {
          // A number that collides is simply skipped; what matters is that rows keep arriving.
        }
      }
    })();
    const seen = new Set<string>();
    let duplicates = 0;
    let pages = 0;
    try {
      let cursor: string | undefined;
      do {
        const page = await listContacts(db, actor, { limit: 100, ...(cursor ? { cursor } : {}) });
        pages += 1;
        for (const c of page.items) {
          if (seen.has(c.id)) duplicates += 1;
          seen.add(c.id);
        }
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
    } finally {
      stop = true;
      await inserter;
    }
    expect(duplicates).toBe(0);
    expect(pages).toBeGreaterThanOrEqual(BIG / 100);
    const missing = [...before].filter((id) => !seen.has(id));
    expect(missing).toEqual([]);
    const strangers = [...seen].filter((id) => !before.has(id) && !added.has(id));
    expect(strangers).toEqual([]);
    expect(added.size).toBeGreaterThan(0);
  }, 180_000);
});

describe('K1: later deletion needs no sequential scan', () => {
  it('purging soft-deleted rows, removing a user and removing an agency are index-driven', async () => {
    // Checked as the owner on the whole table, after making the cases rare, the way they are in life:
    // a few soft-deleted rows and a user who created a few contacts.
    const id = (await makeUser(db, 'rare-creator')).userId;
    await withClient(t.ownerUrl, async (c) => {
      await c.query(
        'update contacts set created_by = $1 where id in (select id from contacts where agency_id = $2 order by id limit 20)',
        [id, small.agencyId],
      );
      await c.query(
        'update contacts set deleted_at = now() where id in (select id from contacts where agency_id = $1 order by id desc limit 30)',
        [small.agencyId],
      );
      await c.query('analyze contacts');
    });
    const purge = await ownerPlan(
      "delete from contacts where deleted_at is not null and deleted_at < now() - interval '30 days'",
    );
    expectOnlyIndexScans(purge, ['contacts_deleted_at_idx']);
    // The foreign key from created_by to users: what PostgreSQL runs when that user is deleted.
    const byUser = await ownerPlan(`select 1 from contacts where created_by = ${lit(id)}::uuid`);
    expectOnlyIndexScans(byUser, ['contacts_created_by_idx']);
    // The foreign key from agency_id: a lookup of one agency's rows by (agency_id, id).
    const byAgency = await ownerPlan(
      `select 1 from contacts where agency_id = ${lit(small.agencyId)}::uuid and id = gen_random_uuid()`,
    );
    expectOnlyIndexScans(byAgency, []);
  });
});
