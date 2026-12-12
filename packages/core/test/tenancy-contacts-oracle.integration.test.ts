import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, searchContacts, type Database } from '../src';
import {
  cleanupTestResources,
  createTenancyTestDatabase,
  type TenancyTestDatabase,
} from '../src/testing';
import { asActor, makeTeam, withClient, type Team } from './helpers';

/**
 * F1: the paged output of app_contact_search equals a brute-force oracle, row for row and in order.
 *
 * The oracle is a separate query written from the documented rules (not from the function's helpers): fold
 * the fields, give each row a tier (0 the query is exactly a field, 1 it starts a field, 2 every word of it
 * starts a word, 3 every word is somewhere in a field), keep the best 10,000 by (tier, newest, id), score
 * tiers 0 to 2 by word similarity, order by (tier, score desc, newest, id). It runs as the owner, scans every
 * row, and shares nothing with the search but contact_fold (checked on its own elsewhere).
 */
const ROWS = 12_000;
const CAP = 10_000;
const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;
let X: Team;
let Y: Team;

beforeAll(async () => {
  t = await createTenancyTestDatabase();
  dbs.push(t);
  db = await createDatabase(
    { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
    { max: 4 },
  );
  X = await makeTeam(db, t.ownerUrl, 'oracle-x');
  Y = await makeTeam(db, t.ownerUrl, 'oracle-y');
  await withClient(t.ownerUrl, async (c) => {
    // Names from small lists so every frequency exists: ties on created_at (three rows per second), some
    // empty fields, three rows with a rare surname, a few soft-deleted rows.
    await c.query(
      `insert into contacts (agency_id, phone_e164, first_name, last_name, email, company, source, created_by,
                             created_at, updated_at, deleted_at)
       select $1, '+1212' || (220 + n / 10000)::text || lpad((n % 10000)::text, 4, '0'),
              case when n % 13 = 0 then null
                   else (array['Ann','Anna','Anne','Bob','Carl','Dina','Ed','Eve','Fay','Gus'])[1 + n % 10] end,
              case when n in (5, 500, 5000) then 'Zyzzyx'
                   else (array['Smith','Patel','O''Hara','Nguyen','García','Müller','Lee','Khan','Brown',
                               'Straße','Ng','Rossi'])[1 + (n / 10) % 12] end,
              'u' || n || '@' || (array['example.test','mail.example.test','corp.example.test'])[1 + n % 3],
              case when n % 9 = 0 then null else 'Acme ' || (n % 50) || ' Company' end,
              'import', $2, now() - make_interval(secs => n / 3), now(),
              case when n % 97 = 0 then now() end
         from generate_series(1, $3::int) n`,
      [X.agencyId, X.owner.userId, ROWS],
    );
    // Another agency holds look-alike rows that must never appear.
    await c.query(
      `insert into contacts (agency_id, phone_e164, first_name, last_name, email, company, source, created_by)
       select $1, '+1415' || (220 + n / 10000)::text || lpad((n % 10000)::text, 4, '0'),
              'Bob', 'Smith', 'u' || n || '@example.test', 'Acme ' || n, 'import', $2
         from generate_series(1, 300) n`,
      [Y.agencyId, Y.owner.userId],
    );
    await c.query('analyze contacts');
  });
}, 120_000);

afterAll(async () => {
  await db.close();
  await cleanupTestResources(dbs, []);
});

interface Expected {
  ids: string[];
  truncated: boolean;
}

/** The whole expected answer for `q`, computed row by row in SQL as the owner. */
async function oracle(q: string): Promise<Expected> {
  const trimmed = q.trim();
  const phoneMode = /^[0-9\s().+-]+$/.test(trimmed) && /[0-9]/.test(trimmed);
  const digits = trimmed.replace(/[^0-9]/g, '');
  const national = digits.startsWith('1') ? digits.slice(1) : digits;
  const asPhone = phoneMode && national.length >= 3;
  const asEmail = !asPhone && trimmed.includes('@');
  return withClient(t.ownerUrl, async (c) => {
    const fold = (
      await c.query<{ f: string }>(
        `select btrim(regexp_replace(contact_fold($1), '\\s+', ' ', 'g')) as f`,
        [asPhone ? digits : trimmed],
      )
    ).rows[0]?.f as string;
    const prefix = asPhone ? `+1${national}` : null;
    const part1 = asPhone
      ? await c.query<{ id: string }>(
          `select id from contacts where agency_id = $1 and deleted_at is null and starts_with(phone_e164, $2)
            order by phone_e164 collate "C"`,
          [X.agencyId, prefix],
        )
      : asEmail
        ? await c.query<{ id: string }>(
            `select id from contacts where agency_id = $1 and deleted_at is null and starts_with(email, $2)
              order by email collate "C", id`,
            [X.agencyId, fold],
          )
        : { rows: [] as { id: string }[] };
    const textPart = !asPhone || national.length < 7;
    if (!textPart || (asEmail && fold.includes(' '))) {
      return { ids: part1.rows.map((r) => r.id), truncated: false };
    }
    const terms = asEmail ? [fold] : [...new Set(fold.split(' '))];
    const res = await c.query<{ id: string; total: number }>(
      `with q as (select $2::text as fold, $3::text[] as terms),
       f as (
         select c.id, c.created_at,
                array[contact_fold(coalesce(c.first_name, '')), contact_fold(coalesce(c.last_name, '')),
                      contact_fold(btrim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, ''))),
                      contact_fold(coalesce(c.company, '')), coalesce(c.email, '')] as fs
           from contacts c
          where c.agency_id = $1 and c.deleted_at is null
            and ($4::text is null or not starts_with(c.phone_e164, $4))
            and ($5::text is null or c.email is null or not starts_with(c.email, $5))
            and (not $6::boolean or position((select fold from q) in coalesce(c.email, '')) > 0)
       ), t as (
         select f.*, case
           when (select fold from q) = any (f.fs) then 0
           when exists (select 1 from unnest(f.fs) x where starts_with(x, (select fold from q))) then 1
           when not exists (select 1 from unnest((select terms from q)) w
                             where not exists (select 1 from unnest(f.fs) x
                                                where starts_with(x, w) or position(' ' || w in x) > 0)) then 2
           when not exists (select 1 from unnest((select terms from q)) w
                             where not exists (select 1 from unnest(f.fs) x where position(w in x) > 0)) then 3
         end as tier
           from f
       ), m as (select * from t where tier is not null),
       kept as (select * from m order by tier, created_at desc, id limit ${CAP}),
       scored as (
         select k.*, case when k.tier < 3
                          then round(greatest(word_similarity((select fold from q), k.fs[3]),
                                              word_similarity((select fold from q), k.fs[4]),
                                              word_similarity((select fold from q), k.fs[5]))::numeric * 10000)::integer
                          else 0 end as sim
           from kept k)
       select id, (select count(*) from m)::int as total
         from scored order by tier, sim desc, created_at desc, id`,
      [X.agencyId, fold, terms, prefix, asEmail ? fold : null, asEmail],
    );
    return {
      ids: [...part1.rows.map((r) => r.id), ...res.rows.map((r) => r.id)],
      truncated: (res.rows[0]?.total ?? 0) > CAP,
    };
  });
}

/** Every page of the real search, 100 at a time. */
async function actual(q: string): Promise<Expected> {
  const ids: string[] = [];
  let truncated = false;
  let cursor: string | undefined;
  let first = true;
  do {
    const page = await searchContacts(db, asActor(X.owner.userId, X.agencyId), {
      q,
      limit: 100,
      ...(cursor === undefined ? {} : { cursor }),
    });
    ids.push(...page.contacts.map((c) => c.id));
    if (first) truncated = page.truncated;
    else if (page.contacts.length > 0)
      expect(page.truncated, `truncated on a later page of ${q}`).toBe(truncated);
    first = false;
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return { ids, truncated };
}

const CASES: [string, string][] = [
  ['a term that is in every row (more than the cap)', 'exa'],
  ['a mid-frequency term', 'bob'],
  ['a mid-frequency first name that is also a prefix of others', 'ann'],
  ['a multi-term query', 'dina patel'],
  ['a multi-term query whose words are in different fields', 'eve acme 4'],
  ['a repeated term', 'ex ex ex'],
  ['a rare term (3 rows)', 'zyzzyx'],
  ['a fragment from the middle of words', 'mpany 1'],
  ['an apostrophe', "o'hara"],
  ['an accent folded', 'garcia'],
  ['a sharp s folded, typed the other way', 'STRASSE'],
  ['an umlaut typed with its accent', 'M\u00FCller'],
  ['phone digits plus text (digits also searched in the text fields)', '221'],
  ['phone digits with a prefix that matches rows, and the same digits as text', '212 221'],
  ['phone digits, a full number (phone part only)', '+1 (212) 220-0042'],
  ['an email that contains the query', '@mail.example'],
  ['an email prefix and contains', 'u12@'],
  ['five punctuation terms', '. . . . .'],
];

describe('F1: the search equals the brute-force oracle', () => {
  it.each(CASES)(
    'F1: %s: identical rows, order and truncated flag',
    async (_label, q) => {
      const want = await oracle(q);
      const got = await actual(q);
      expect(want.ids.length, `the oracle finds something for ${q}`).toBeGreaterThan(0);
      expect(got.ids.length, `row count for ${q}`).toBe(want.ids.length);
      const missing = want.ids.filter((id) => !new Set(got.ids).has(id));
      const extra = got.ids.filter((id) => !new Set(want.ids).has(id));
      expect({ missing: missing.length, extra: extra.length }).toEqual({ missing: 0, extra: 0 });
      const firstDifference = got.ids.findIndex((id, i) => id !== want.ids[i]);
      expect(firstDifference, `first position that differs for ${q}`).toBe(-1);
      expect(got.truncated).toBe(want.truncated);
      expect(new Set(got.ids).size, 'no row twice').toBe(got.ids.length);
    },
    120_000,
  );

  it('F1: the cap case is really over the cap and cut at it', async () => {
    const got = await actual('exa');
    expect(got.truncated).toBe(true);
    expect(got.ids).toHaveLength(CAP);
  }, 120_000);

  it('F1: the rare term finds exactly its three rows', async () => {
    expect((await actual('zyzzyx')).ids).toHaveLength(3);
  });
});
