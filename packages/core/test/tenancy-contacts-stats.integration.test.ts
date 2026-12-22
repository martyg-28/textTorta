import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, listContacts, searchContacts, type Database } from '../src';
import {
  cleanupTestResources,
  createTenancyTestDatabase,
  type TenancyTestDatabase,
} from '../src/testing';
import { asActor, makeTeam, withClient, type Team } from './helpers';

/**
 * A search when the planner knows nothing about the table: freshly filled, never analyzed (the state after a
 * restore or a bulk import, before autovacuum reaches it). The substring probe must still go through its own
 * index; any other plan computes the keys of every contact of every agency, once per shard.
 */

const BIG = 3_000;
const SMALL = 5;

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;
let big: Team;
let small: Team;
let client: pg.Client;

async function seed(team: Team, from: number, count: number): Promise<void> {
  await withClient(t.ownerUrl, (c) =>
    c.query(
      `insert into contacts (agency_id, phone_e164, first_name, last_name, source, created_by)
       select $1, '+1212' || (2200000 + n)::text, 'Ann', 'Obrien' || n, 'import', $2
         from generate_series($3::int, $3::int + $4::int - 1) n`,
      [team.agencyId, team.owner.userId, from, count],
    ),
  );
}

/** Rows found, contacts fetched from the table and the time of one substring search of `team`. */
async function search(team: Team): Promise<{ n: number; fetched: number; ms: number }> {
  await client.query('begin');
  try {
    await client.query(
      "select set_config('app.agency_id', $1, true), set_config('app.user_id', $2, true)",
      [team.agencyId, team.owner.userId],
    );
    const counters = `select (pg_stat_get_xact_tuples_returned('contacts'::regclass)
        + pg_stat_get_xact_tuples_fetched('contacts'::regclass)
        + (select coalesce(sum(pg_stat_get_xact_tuples_fetched(indexrelid)), 0)
             from pg_index where indrelid = 'contacts'::regclass))::int as n`;
    const before = (await client.query<{ n: number }>(counters)).rows[0]?.n ?? 0;
    const started = performance.now();
    const r = await client.query<{ items: unknown[] }>(
      "select items from app_contact_search('brien', null, 50)",
    );
    const ms = performance.now() - started;
    const after = (await client.query<{ n: number }>(counters)).rows[0]?.n ?? 0;
    return { n: r.rows[0]?.items.length ?? 0, fetched: after - before, ms };
  } finally {
    await client.query('rollback');
  }
}

beforeAll(async () => {
  t = await createTenancyTestDatabase();
  dbs.push(t);
  db = await createDatabase(
    { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
    { max: 4 },
  );
  await withClient(t.ownerUrl, (c) =>
    c.query('alter table contacts set (autovacuum_enabled = false)'),
  );
  big = await makeTeam(db, t.ownerUrl, 'stats-big');
  small = await makeTeam(db, t.ownerUrl, 'stats-small');
  await seed(small, 1, SMALL);
  client = new pg.Client({ connectionString: t.appUrl });
  await client.connect();
}, 300_000);

afterAll(async () => {
  await client.end();
  await db.close();
  await cleanupTestResources(dbs, []);
});

describe('contact search without table statistics', () => {
  it('a substring search reads its own matches only, however many contacts another agency holds', async () => {
    const alone = await search(small);
    expect(alone.n).toBe(SMALL);
    await seed(big, 1_000, BIG);
    const beside = await search(small);
    expect(beside.n).toBe(SMALL);
    expect(beside.fetched).toBe(alone.fetched);
    expect(beside.fetched).toBeLessThanOrEqual(2 * SMALL);
  });

  it('the big agency is searched through the index too', async () => {
    const r = await search(big);
    expect(r.n).toBe(50);
    // At most the candidate budget and the first page, never the 64 full passes of a plan without the index.
    expect(r.fetched).toBeLessThanOrEqual(2_100);
    expect(r.ms).toBeLessThan(1_000);
  });
});

/** Contacts fetched from the table and its indexes by the statement `sql`, in the current transaction of `c`. */
const FETCHED = `select (pg_stat_get_xact_tuples_fetched('contacts'::regclass)
    + (select coalesce(sum(pg_stat_get_xact_tuples_fetched(indexrelid)), 0)
         from pg_index where indrelid = 'contacts'::regclass))::int as n`;

describe('contact search on a connection that has already read contacts', () => {
  it('uses its indexes after the same session has listed contacts as the application role', async () => {
    await withClient(t.ownerUrl, (c) => c.query('analyze contacts'));
    // One connection, so that the listing and the searches share one session, as in a web server's pool.
    const one = await createDatabase(
      { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
      { max: 1 },
    );
    try {
      const actor = asActor(big.owner.userId, big.agencyId);
      expect((await listContacts(one, actor, { limit: 50 })).items).toHaveLength(50);
      for (const q of ['obrien1000', 'brien', 'ann']) {
        const fetched = await one.withTenant(big.agencyId, big.owner.userId, async (c) => {
          const before = (await c.query<{ n: number }>(FETCHED)).rows[0]?.n ?? 0;
          await c.query('select items from app_contact_search($1, null, 50)', [q]);
          return ((await c.query<{ n: number }>(FETCHED)).rows[0]?.n ?? 0) - before;
        });
        // A page and the candidate budget at most; without the indexes it is the whole agency and more.
        expect(fetched, q).toBeLessThanOrEqual(2_300);
      }
      expect((await searchContacts(one, actor, { q: 'obrien1000' })).items).toHaveLength(1);
    } finally {
      await one.close();
    }
  });

  it('the application role can execute every function an index of a table it reads is written with', async () => {
    const r = await withClient(t.ownerUrl, (c) =>
      c.query<{ index: string; fn: string }>(
        `with recursive used(index, oid) as (
           select i.indexrelid::regclass::text, d.refobjid
             from pg_index i
             join pg_depend d on d.classid = 'pg_class'::regclass and d.objid = i.indexrelid
                             and d.refclassid = 'pg_proc'::regclass
           union
           select u.index, d.refobjid
             from used u
             join pg_depend d on d.classid = 'pg_proc'::regclass and d.objid = u.oid
                             and d.refclassid = 'pg_proc'::regclass
         )
         select u.index, u.oid::regprocedure::text as fn
           from used u
           join pg_proc p on p.oid = u.oid
           join pg_language l on l.oid = p.prolang
           join pg_index i on i.indexrelid = u.index::regclass
          where p.pronamespace = 'public'::regnamespace and l.lanname = 'sql'
            and has_any_column_privilege('tt_app', i.indrelid, 'select')
            and not has_function_privilege('tt_app', p.oid, 'execute')`,
      ),
    );
    expect(r.rows).toEqual([]);
  });
});
