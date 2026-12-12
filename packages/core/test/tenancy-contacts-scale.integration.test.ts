import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  classifyQuery,
  contacts,
  createContact,
  createDatabase,
  listContacts,
  type ContactQuery,
  type Database,
  type TenantClient,
} from '../src';
import {
  cleanupTestResources,
  createTenancyTestDatabase,
  type TenancyTestDatabase,
} from '../src/testing';
import { asActor, makeTeam, withClient, type Team } from './helpers';

/**
 * 200,000 contacts in one agency and 5,000 in another, in one real database. The queries the API runs are
 * planned and timed as tt_app inside the tenant context: no sequential scan on contacts, the intended index,
 * and each under 200 ms.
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

const search =
  (query: ContactQuery, cursor?: string, limit = 50) =>
  (client: TenantClient) =>
    contacts.search(client, big.agencyId, query, cursor, limit);

async function expectIndexed(
  fn: (client: TenantClient) => Promise<unknown>,
  indexNames: string[],
): Promise<void> {
  const plans = await plansFor(big, fn);
  expect(plans).toHaveLength(1);
  const all = plans[0] as PlanNode[];
  const onContacts = all.filter((n) => n['Relation Name'] === 'contacts');
  expect(onContacts.length).toBeGreaterThan(0);
  expect(
    all.filter((n) => n['Node Type'] === 'Seq Scan'),
    'sequential scan',
  ).toEqual([]);
  const used = all
    .filter((n) => /Index/.test(n['Node Type']))
    .map((n) => n['Index Name'])
    .filter((n): n is string => n !== undefined);
  for (const name of indexNames) expect(used, `plan uses ${name}`).toContain(name);
}

/** The slowest of five timed runs after one warm-up. TT_SCALE_REPORT=1 prints every figure to stderr. */
async function timeIt(label: string, run: () => Promise<unknown>): Promise<number> {
  await run(); // connections, caches
  const times: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    const started = performance.now();
    await run();
    times.push(performance.now() - started);
  }
  const slowest = Math.max(...times);
  if (process.env.TT_SCALE_REPORT === '1') {
    const sorted = [...times].sort((a, b) => a - b);
    process.stderr.write(
      `scale ${label}: median ${(sorted[2] as number).toFixed(1)} ms, max ${slowest.toFixed(1)} ms\n`,
    );
  }
  return slowest;
}

describe('M2a: search and pagination on 200,000 contacts use indexes and answer in under 200 ms (C3)', () => {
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

  it('phone-prefix search uses the text_pattern_ops index and is fast', async () => {
    const query = classifyQuery('(212) 55');
    await expectIndexed(search(query), ['contacts_phone_prefix_idx']);
    const page = await listContacts(db, actor(), { q: '212' });
    expect(page.contacts.length).toBe(50);
    expect(page.contacts.every((c) => c.phone.startsWith('+1212'))).toBe(true);
    for (const q of ['212', '+1 415 55', '9', '1-8']) {
      const ms = await timeIt(`phone ${q}`, () => listContacts(db, actor(), { q }));
      expect(ms, `phone ${q}`).toBeLessThan(BUDGET_MS);
    }
  });

  it('email-prefix search uses the email index and is fast', async () => {
    const query = classifyQuery('u12345@');
    await expectIndexed(search(query), ['contacts_email_prefix_idx']);
    const page = await listContacts(db, actor(), { q: 'u12345' + '@' });
    expect(page.contacts.map((c) => c.email?.startsWith('u12345@'))).toEqual([true]);
    for (const q of ['u12345@', 'U1999', 'u1@mail', 'u@']) {
      const ms = await timeIt(`email ${q}`, () =>
        listContacts(db, actor(), { q: q.includes('@') ? q : `${q}@` }),
      );
      expect(ms, `email ${q}`).toBeLessThan(BUDGET_MS);
    }
  });

  it('name search uses the name indexes and is fast, most similar first', async () => {
    const sample = await withClient(t.ownerUrl, (c) =>
      c.query<{ last_name: string; first_name: string }>(
        'select last_name, first_name from contacts where agency_id = $1 order by id limit 1',
        [big.agencyId],
      ),
    );
    const surname = sample.rows[0]?.last_name as string;
    const given = sample.rows[0]?.first_name as string;
    const nameIndexes = [
      'contacts_first_lc_idx',
      'contacts_last_lc_idx',
      'contacts_company_lc_idx',
    ];
    await expectIndexed(search(classifyQuery(surname)), nameIndexes);
    await expectIndexed(search(classifyQuery(`${given} ${surname}`)), nameIndexes);
    const page = await listContacts(db, actor(), { q: `${given} ${surname}` });
    expect(page.contacts.length).toBeGreaterThan(0);
    expect(page.contacts.every((c) => c.lastName === surname)).toBe(true);
    for (const q of [
      surname,
      `${given} ${surname}`,
      'company 4999',
      surname.slice(0, 4),
      // A fixed common first name: the sampled one can be two letters, which a name search refuses.
      'fay',
      'company',
    ]) {
      const ms = await timeIt(`name ${q}`, () => listContacts(db, actor(), { q }));
      expect(ms, `name ${q}`).toBeLessThan(BUDGET_MS);
    }
  });

  it('the first page and a page deep into the list use the keyset index and are fast', async () => {
    await expectIndexed(search(classifyQuery('')), ['contacts_agency_created_idx']);
    let cursor: string | undefined;
    // Walk 1,000 rows forward, then check the plan and time of the next page from that cursor.
    for (let i = 0; i < 10; i += 1) {
      const page = await listContacts(db, actor(), { limit: 100, ...(cursor ? { cursor } : {}) });
      cursor = page.nextCursor ?? undefined;
    }
    expect(cursor).toBeDefined();
    const deepPlan = (await plansFor(big, search(classifyQuery(''), cursor, 100)))[0];
    expect((deepPlan ?? []).filter((n) => n['Node Type'] === 'Seq Scan')).toEqual([]);
    const indexScan = (deepPlan ?? []).find((n) => /Index/.test(n['Node Type']));
    expect(indexScan?.['Index Name']).toBe('contacts_agency_created_idx');
    expect(
      await timeIt('deep keyset page (after 1,000 rows)', () =>
        listContacts(db, actor(), { limit: 100, ...(cursor ? { cursor } : {}) }),
      ),
    ).toBeLessThan(BUDGET_MS);
    expect(await timeIt('first page', () => listContacts(db, actor()))).toBeLessThan(BUDGET_MS);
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
