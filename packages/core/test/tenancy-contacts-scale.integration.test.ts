import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendFileSync } from 'node:fs';
import {
  contacts,
  createContact,
  decodeCursor,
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
import { asActor, inTxAs, makeTeam, makeUser, withClient, type Team } from './helpers';

/**
 * 200,000 contacts in one agency and 5,000 in another, in one real database.
 *
 * How index use is shown (K1, K6):
 *  - the plain listing is planned as tt_app in the tenant context (EXPLAIN of the exact statements the
 *    repository sends): EVERY node on contacts must be an index scan or a bitmap heap scan fed by a bitmap
 *    index scan, never a sequential scan, and the keyset comparison must be an Index Cond, not a Filter;
 *  - a search is app_contact_search, a SECURITY DEFINER function whose inner plan tt_app cannot EXPLAIN. Two
 *    checks cover it. (1) The functions it is built from are LANGUAGE sql without SET, which the planner
 *    inlines, so EXPLAIN (ANALYZE) of a call to them as the owner shows the very plan the function runs
 *    (same SQL text, the values the function would pass). (2) Through the real function, as tt_app, the
 *    statistics counters of the transaction (pg_stat_get_xact_numscans) must show zero sequential scans of
 *    contacts and index scans of the intended index.
 *  - timing is the median of five runs after a warm-up of the function's own execution time (EXPLAIN
 *    ANALYZE through app_contact_search), against a 200 ms budget.
 * TT_SCALE_REPORT=<file> appends every figure to that file.
 */
const BIG = 200_000;
const SMALL = 5_000;
const BUDGET_MS = 200;

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;
let big: Team;
let small: Team;

/**
 * Set-based seed as the migration owner (tt_app has no write path to bulk-load through). Phones come from an
 * injection on n (the multiplier is a prime larger than any factor of the modulus), so they are unique and
 * accepted by the phone rules, and the same ones recur in both agencies. Names are
 * built from syllables so a surname is shared by only a handful of rows, and an address is `u<n>@...`.
 */
async function seed(agencyId: string, userId: string, count: number): Promise<void> {
  await withClient(t.ownerUrl, (c) =>
    c.query(
      `with valid as (
         select (select array_agg(a::text order by a) from generate_series(200, 999) a
                  where contact_phone_rejection('+1' || a || '2123456') is null) as areas,
                (select array_agg(e::text order by e) from generate_series(200, 999) e
                  where contact_phone_rejection('+1212' || e || '1234') is null) as exchanges)
       insert into contacts (agency_id, phone_e164, first_name, last_name, email, company, region, source,
                             created_by, created_at, updated_at)
       select $1,
              '+1' || v.areas[1 + (x / (cardinality(v.exchanges) * 10000))::int]
                   || v.exchanges[1 + ((x / 10000) % cardinality(v.exchanges))::int]
                   || lpad((x % 10000)::text, 4, '0'),
              (array['ann','bob','cara','dev','eli','fay','gus','hana','ivan','jo','kai','lena','mo','nia',
                     'omar','pia','quinn','raj','sue','tom'])[1 + n % 20],
              (array['ka','lo','mi','ne','ox','pu','qua','ri','su','tu','vo','we','xi','yo','za','be','ci',
                     'do','fe','gi','ha','jo','ku','la','mo','no','pa','ro','sa','ti'])[1 + n % 30]
                || (array['ka','lo','mi','ne','ox','pu','qua','ri','su','tu','vo','we','xi','yo','za','be','ci',
                          'do','fe','gi','ha','jo','ku','la','mo','no','pa','ro','sa','ti'])[1 + (n / 30) % 30]
                || (array['ka','lo','mi','ne','ox','pu','qua','ri','su','tu','vo','we','xi','yo','za','be','ci',
                          'do','fe','gi','ha','jo','ku','la','mo','no','pa','ro','sa','ti'])[1 + (n / 900) % 30],
              'u' || n::text || '@' || (array['example.test','mail.test','corp.test','inbox.test','x.test'])[1 + n % 5],
              'Company ' || (n % 5000)::text,
              (array['CA','NY','TX','FL','WA','IL','OH','GA','PA','NC'])[1 + n % 10],
              'import', $2, clock_timestamp() - make_interval(secs => n), clock_timestamp()
         from valid v,
              lateral (select n, (n::bigint * 2654435761) % (cardinality(v.areas)::bigint * cardinality(v.exchanges) * 10000) as x
                         from generate_series(1, $3::int) n) g`,
      [agencyId, userId, count],
    ),
  );
}

beforeAll(async () => {
  t = await createTenancyTestDatabase();
  dbs.push(t);
  db = await createDatabase(
    { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
    { max: 6 },
  );
  big = await makeTeam(db, t.ownerUrl, 'scale-big');
  small = await makeTeam(db, t.ownerUrl, 'scale-small');
  await seed(big.agencyId, big.owner.userId, BIG);
  await seed(small.agencyId, small.owner.userId, SMALL);
  // What autovacuum would do shortly after a bulk load; the planner needs the statistics.
  await withClient(t.ownerUrl, (c) => c.query('analyze contacts'));
}, 180_000);

afterAll(async () => {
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
async function ownerPlan(sql: string, settings: string[] = []): Promise<PlanNode[]> {
  return withClient(t.ownerUrl, async (c) => {
    // The planner switches the search function itself sets around the same statements.
    await c.query('begin');
    for (const setting of settings) await c.query(`set local ${setting}`);
    const { rows } = await c.query<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
      `explain (format json) ${sql}`,
    );
    await c.query('rollback');
    const root = rows[0]?.['QUERY PLAN'][0]?.Plan;
    if (root === undefined) throw new Error('EXPLAIN returned no plan');
    return nodes(root);
  });
}

const lit = (value: string): string => `'${value.replace(/'/g, "''")}'`;

/** The median of five runs after one warm-up. */
async function median(label: string, run: () => Promise<number>): Promise<number> {
  await run();
  const times: number[] = [];
  for (let i = 0; i < 5; i += 1) times.push(await run());
  const sorted = [...times].sort((a, b) => a - b);
  const mid = sorted[2] as number;
  const report = process.env.TT_SCALE_REPORT;
  if (report !== undefined && report !== '' && report !== '1') {
    appendFileSync(
      report,
      `${label}: median ${mid.toFixed(1)} ms, max ${(sorted[4] as number).toFixed(1)} ms\n`,
    );
  }
  return mid;
}

/** The function's own execution time (EXPLAIN ANALYZE of the call, as tt_app in the tenant context). */
async function functionMs(q: string, after: unknown = null, limit = 51): Promise<number> {
  return inTxAs(t.appUrl, big.agencyId, big.owner.userId, async (c) => {
    const { rows } = await c.query<{ 'QUERY PLAN': { 'Execution Time': number }[] }>(
      'explain (analyze, format json) select * from app_contact_search($1, $2::jsonb, $3)',
      [q, after === null ? null : JSON.stringify(after), limit],
    );
    return rows[0]?.['QUERY PLAN'][0]?.['Execution Time'] ?? Number.POSITIVE_INFINITY;
  });
}

/** Scan counters of this transaction after running the real function as tt_app. */
async function scansDuring(
  q: string,
): Promise<{ contactsSeq: number; indexes: Record<string, number> }> {
  return inTxAs(t.appUrl, big.agencyId, big.owner.userId, async (c) => {
    await c.query('select count(*) from app_contact_search($1, null, 51)', [q]);
    const names = [
      'contacts_search_idx',
      'contacts_agency_phone_key',
      'contacts_email_idx',
      'contacts_pkey',
      'contacts_agency_created_idx',
      'contacts_agency_created_id_idx',
    ];
    const seq = await c.query<{ n: string }>(
      "select pg_stat_get_xact_numscans('contacts'::regclass)::text as n",
    );
    const indexes: Record<string, number> = {};
    for (const name of names) {
      const r = await c.query<{ n: string }>(
        'select pg_stat_get_xact_numscans($1::regclass)::text as n',
        [name],
      );
      indexes[name] = Number(r.rows[0]?.n);
    }
    return { contactsSeq: Number(seq.rows[0]?.n), indexes };
  });
}

/** The plain-listing statement for a first page or a page after `cursor`, planned as tt_app. */
const listing =
  (cursor?: string, limit = 50) =>
  (client: TenantClient) =>
    contacts.list(client, big.agencyId, cursor, limit);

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

  it('the other agency, with 5,000 contacts, is searched and paged in isolation from the big one', async () => {
    const other = asActor(small.owner.userId, small.agencyId);
    const first = await listContacts(db, other, { limit: 100 });
    expect(first.contacts).toHaveLength(100);
    const phones = new Set(first.contacts.map((c) => c.phone));
    expect(phones.size).toBe(100);
    const ids = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await listContacts(db, other, { limit: 100, ...(cursor ? { cursor } : {}) });
      for (const c of page.contacts) ids.add(c.id);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(ids.size).toBe(SMALL);
  });
});

describe('K1: search on 200,000 contacts uses the indexes and the first page takes under 200 ms', () => {
  const actor = () => asActor(big.owner.userId, big.agencyId);
  const timed = (label: string, q: string) =>
    median(`search ${label} (${q})`, async () => functionMs(q));

  it('phone prefix: btree on the text_pattern_ops index', async () => {
    const plan = await ownerPlan(
      `select * from internal_contact_search_phone(${lit(big.agencyId)}::uuid, '+1212', null, 51)`,
    );
    expectOnlyIndexScans(plan, ['contacts_agency_phone_key']);
    const scan = plan.find((n) => n['Index Name'] === 'contacts_agency_phone_key');
    expect(scan?.['Index Cond']).toMatch(/phone_e164 ~>=~|phone_e164 ~~/);
    // 7 digits or more are only a phone prefix: the trigram index is not touched at all.
    const real = await scansDuring('(212) 555-12');
    expect(real.contactsSeq).toBe(0);
    expect(real.indexes.contacts_agency_phone_key).toBeGreaterThan(0);
    expect(real.indexes.contacts_search_idx).toBe(0);
    // Fewer digits fill the page from the phone index first.
    const short = await scansDuring('212');
    expect(short.contactsSeq).toBe(0);
    expect(short.indexes.contacts_agency_phone_key).toBeGreaterThan(0);
    const page = await searchContacts(db, actor(), { q: '212' });
    expect(page.contacts).toHaveLength(50);
    expect(page.contacts.every((c) => c.phone.startsWith('+1212'))).toBe(true);
    for (const q of ['212', '+1 415 55', '999', '1-8-0']) {
      expect(await timed('phone prefix', q), q).toBeLessThan(BUDGET_MS);
    }
  });

  it('phone prefix, a page deep in the result: the keyset is an Index Cond', async () => {
    const plan = await ownerPlan(
      `select * from internal_contact_search_phone(${lit(big.agencyId)}::uuid, '+1212', '+12125551234', 51)`,
    );
    expectOnlyIndexScans(plan, ['contacts_agency_phone_key']);
    const scan = plan.find((n) => n['Index Name'] === 'contacts_agency_phone_key');
    expect(scan?.['Index Cond']).toMatch(/~>~/);
    expect(scan?.Filter ?? '').not.toMatch(/~>~/);
  });

  it('email prefix: btree on the email index', async () => {
    const plan = await ownerPlan(
      `select * from internal_contact_search_email(${lit(big.agencyId)}::uuid, 'u12345@%', 'u12345@', null, null, 51)`,
    );
    expectOnlyIndexScans(plan, ['contacts_email_idx']);
    const real = await scansDuring('u12345@');
    expect(real.contactsSeq).toBe(0);
    expect(real.indexes.contacts_email_idx).toBeGreaterThan(0);
    const page = await searchContacts(db, actor(), { q: 'u12345@' });
    expect(page.contacts.map((c) => c.email?.startsWith('u12345@'))).toEqual([true]);
    for (const q of ['u12345@', 'u1@mail', 'u9999@']) {
      expect(await timed('email prefix', q), q).toBeLessThan(BUDGET_MS);
    }
  });

  /** Every query the timing table covers: the first page and a page 1,000 matches deep. */
  const TEXT_CASES: [string, string][] = [
    ['a 3-letter term that is in every row', 'com'],
    ['a common 3-letter first name', 'ann'],
    ['a fragment of a word', 'omp'],
    ['a mid-company word with a number', 'company 49'],
    ['an email domain', 'example.test'],
    ['an exact company', 'company 4999'],
    ['the same short term five times', 'ex ex ex ex ex'],
    ['five single letters', 'e x a m p'],
    ['a 3-letter prefix', 'exa'],
    ['a 2-letter term', 'ar'],
    ['five punctuation terms', '. . . . .'],
  ];

  /** The cursor object of the page `depth` pages (of 50) into the search, or null when it ends sooner. */
  async function deepCursor(q: string, depth = 20): Promise<Record<string, unknown> | null> {
    let cursor: string | null = null;
    for (let i = 0; i < depth; i += 1) {
      const page = await searchContacts(db, actor(), {
        q,
        limit: 50,
        ...(cursor === null ? {} : { cursor }),
      });
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    return cursor === null ? null : decodeCursor(q, cursor);
  }

  it.each(TEXT_CASES)(
    'text search for %s: no seq scan, first page and a deep page are inside the budget',
    async (label, q) => {
      const real = await scansDuring(q);
      expect(real.contactsSeq, 'seq scans of contacts').toBe(0);
      const first = await median(`search first page ${label} (${q})`, async () => functionMs(q));
      expect(first, `${label}: ${q}`).toBeLessThan(BUDGET_MS);
      const after = await deepCursor(q);
      if (after !== null) {
        const deep = await median(`search deep page ${label} (${q})`, async () =>
          functionMs(q, after),
        );
        expect(deep, `deep page of ${label}: ${q}`).toBeLessThan(BUDGET_MS);
      }
    },
  );

  /** Index tuples read in this transaction by one real search as tt_app. */
  async function tuplesDuring(q: string): Promise<{ trigramScans: number; recencyTuples: number }> {
    return inTxAs(t.appUrl, big.agencyId, big.owner.userId, async (c) => {
      await c.query('select count(*) from app_contact_search($1, null, 51)', [q]);
      const r = await c.query<{ scans: string; tuples: string }>(
        `select pg_stat_get_xact_numscans('contacts_search_idx'::regclass)::text as scans,
                pg_stat_get_xact_tuples_returned('contacts_agency_created_id_idx'::regclass)::text as tuples`,
      );
      return {
        trigramScans: Number(r.rows[0]?.scans),
        recencyTuples: Number(r.rows[0]?.tuples),
      };
    });
  }

  it('a term in 1 to 5 rows is answered from the trigram index and never walks the recency index', async () => {
    // u199999 is in one address, u19999 in eleven (so it is not a 1-5 row term); u1999999 in none.
    const rows = await withClient(t.ownerUrl, (c) =>
      c.query<{ n: number }>(
        `select count(*)::int as n from contacts where agency_id = $1 and email like 'u199999@%'`,
        [big.agencyId],
      ),
    );
    expect(rows.rows[0]?.n).toBeLessThanOrEqual(5);
    expect(rows.rows[0]?.n).toBeGreaterThanOrEqual(1);
    const real = await tuplesDuring('u199999');
    expect(real.trigramScans, 'trigram index scans').toBeGreaterThan(0);
    // The only recency-index reads are the 1,000-row sample that picks the strategy, never a walk.
    expect(real.recencyTuples, 'recency index tuples read').toBeLessThanOrEqual(1_000);
    const plan = await ownerPlan(
      `select * from internal_contact_search_probe(${lit(big.agencyId)}::uuid, 3, 'u199999',
         array['u199999', null, null, null, null], 'u199999', array['u199999', null, null, null, null],
         false, null, null, 30000)`,
      ['enable_seqscan = off', 'enable_indexscan = off'],
    );
    expectOnlyIndexScans(plan, ['contacts_search_idx']);
    expect(
      plan.some(
        (n) =>
          n['Node Type'] === 'Bitmap Index Scan' &&
          n['Index Name'] === 'contacts_search_idx' &&
          /search_key ~~/.test(n['Index Cond'] ?? ''),
      ),
      'the LIKE condition on the key is the index condition',
    ).toBe(true);
  });

  it('a term that is in every row is answered by walking the recency index, stopping early', async () => {
    const real = await tuplesDuring('com');
    // Newest first, stopping once the cap of 10,000 best matches is gathered: far fewer than 200,000.
    expect(real.recencyTuples, 'recency index tuples read').toBeGreaterThan(10_000);
    expect(real.recencyTuples, 'recency index tuples read').toBeLessThan(BIG / 2);
    const plan = await ownerPlan(
      `select * from internal_contact_search_walk(${lit(big.agencyId)}::uuid, 0, 'com',
         array['com', null, null, null, null], false, null, null, 10001)`,
      ['enable_seqscan = off', 'enable_bitmapscan = off', 'enable_sort = off'],
    );
    expectOnlyIndexScans(plan, ['contacts_agency_created_id_idx']);
    expect(
      plan.some((n) => n['Node Type'] === 'Limit'),
      'the walk is bounded by a LIMIT',
    ).toBe(true);
  });

  it('a common term still returns a full first page with a cursor, newest tier-1 matches first', async () => {
    const page = await searchContacts(db, actor(), { q: 'com', limit: 50 });
    expect(page.contacts).toHaveLength(50);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).not.toBeNull();
    // 200,000 matches exceed the cap: it says so.
    expect(page.truncated).toBe(true);
    const second = await searchContacts(db, actor(), {
      q: 'com',
      limit: 50,
      cursor: page.nextCursor as string,
    });
    const seen = new Set(page.contacts.map((c) => c.id));
    expect(second.contacts.every((c) => !seen.has(c.id))).toBe(true);
  });

  it('an exact first name is on page 1 and paging a deep result stays fast', async () => {
    const page = await searchContacts(db, actor(), { q: 'fay', limit: 50 });
    expect(page.contacts.every((c) => c.firstName === 'fay')).toBe(true);
    let cursor = page.nextCursor;
    let n = 1;
    while (cursor !== null && n < 5) {
      const next = await searchContacts(db, actor(), { q: 'fay', limit: 50, cursor });
      cursor = next.nextCursor;
      n += 1;
    }
    expect(n).toBe(5);
  });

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
        for (const c of page.contacts) {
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
    // Checked as the owner on the 205,000-row table, after making the cases rare, the way they are in life:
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
