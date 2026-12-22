import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createContact,
  createDatabase,
  deleteContact,
  listContacts,
  searchContacts,
  type Contact,
  type Database,
} from '../src';
import {
  cleanupTestResources,
  createTenancyTestDatabase,
  type TenancyTestDatabase,
} from '../src/testing';
import {
  addMember,
  asActor,
  code,
  inTx,
  inTxAs,
  makeTeam,
  makeUser,
  pgError,
  tryQuery,
  withClient,
  type Team,
} from './helpers';

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;
let A: Team;
let B: Team;

const owner = (team: Team) => asActor(team.owner.userId, team.agencyId);

/** Every page of the plain listing, with the limit given, in order. */
async function walkList(team: Team, limit: number): Promise<Contact[][]> {
  const pages: Contact[][] = [];
  let cursor: string | undefined;
  do {
    const page = await listContacts(db, owner(team), {
      ...(cursor === undefined ? {} : { cursor }),
      limit,
    });
    pages.push(page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return pages;
}

/** Every page of a search, with the limit given, in order. */
async function walk(team: Team, q: string, limit: number): Promise<Contact[][]> {
  const pages: Contact[][] = [];
  let cursor: string | undefined;
  do {
    const page = await searchContacts(db, owner(team), {
      q,
      ...(cursor === undefined ? {} : { cursor }),
      limit,
    });
    pages.push(page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return pages;
}

const ids = (pages: Contact[][]): string[] => pages.flat().map((c) => c.id);
const first = async (team: Team, q: string, limit = 50): Promise<Contact[]> =>
  (await searchContacts(db, owner(team), { q, limit })).items;
const phones = async (team: Team, q: string): Promise<string[]> =>
  (await first(team, q)).map((c) => c.phone);

interface Seed {
  phone: string;
  first?: string | null;
  last?: string | null;
  email?: string | null;
  company?: string | null;
  deleted?: boolean;
}

/** One contact, inserted as the owner (the service refuses nothing here, the table CHECKs still apply). */
async function seed(team: Team, rows: Seed[]): Promise<void> {
  await withClient(t.ownerUrl, async (c) => {
    for (const r of rows) {
      await c.query(
        `insert into contacts (agency_id, phone_e164, first_name, last_name, email, company, source,
                               created_by, deleted_at)
         values ($1, $2, $3, $4, $5, $6, 'manual', $7, case when $8 then now() end)`,
        [
          team.agencyId,
          r.phone,
          r.first ?? null,
          r.last ?? null,
          r.email ?? null,
          r.company ?? null,
          team.owner.userId,
          r.deleted ?? false,
        ],
      );
    }
  });
}

/** Set-based filler: `count` contacts named `<prefix><n>` created `n` seconds apart (newest is n = 1). */
async function fill(
  team: Team,
  count: number,
  prefix: string,
  column: 'first_name' | 'company' = 'first_name',
): Promise<void> {
  await withClient(t.ownerUrl, (c) =>
    c.query(
      `insert into contacts (agency_id, phone_e164, ${column}, source, created_by, created_at, updated_at)
       select $1, '+1212' || (220 + n / 10000)::text || lpad((n % 10000)::text, 4, '0'),
              $2 || n, 'manual', $3, clock_timestamp() - make_interval(secs => n), clock_timestamp()
         from generate_series(1, $4::int) n`,
      [team.agencyId, prefix, team.owner.userId, count],
    ),
  );
}

beforeAll(async () => {
  t = await createTenancyTestDatabase();
  dbs.push(t);
  db = await createDatabase(
    { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
    { max: 4 },
  );
  A = await makeTeam(db, t.ownerUrl, 'search-a');
  B = await makeTeam(db, t.ownerUrl, 'search-b');
  // 120 filler contacts for A and 30 for B in the 212 and 415 area codes (set-based, as the owner).
  for (const [team, count] of [
    [A, 120],
    [B, 30],
  ] as const) {
    await withClient(t.ownerUrl, (c) =>
      c.query(
        `insert into contacts (agency_id, phone_e164, first_name, last_name, email, company, source, created_by,
                               created_at, updated_at)
         select $1, '+1' || (case when n % 2 = 0 then '212' else '415' end) || '555' || lpad(n::text, 4, '0'),
                'Filler' || n, 'Person' || (n % 7), 'filler@d' || n || '.test', 'Acme ' || (n % 3), 'import', $2,
                clock_timestamp() - make_interval(secs => n), clock_timestamp()
           from generate_series(1, $3::int) n`,
        [team.agencyId, team.owner.userId, count],
      ),
    );
  }
});

afterAll(async () => {
  await db.close();
  await cleanupTestResources(dbs, []);
});

describe('M2a: listing and keyset pagination', () => {
  it('lists newest first, 50 by default, with a cursor and no total', async () => {
    const page = await listContacts(db, owner(A));
    expect(page.items).toHaveLength(50);
    expect(page.nextCursor).toEqual(expect.any(String));
    expect(page.partial).toBe(false);
    expect(Object.keys(page).sort()).toEqual(['items', 'nextCursor', 'partial']);
    const times = page.items.map((c) => c.createdAt.getTime());
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  it.each([1, 7, 50, 100])(
    'walks every contact exactly once with a page size of %i',
    async (limit) => {
      const all = ids(await walkList(A, limit));
      expect(all).toHaveLength(120);
      expect(new Set(all).size).toBe(120);
    },
  );

  it('a last page has no cursor, and an empty agency has an empty first page', async () => {
    const last = await listContacts(db, owner(A), { limit: 100 });
    const second = await listContacts(db, owner(A), {
      limit: 100,
      ...(last.nextCursor === null ? {} : { cursor: last.nextCursor }),
    });
    expect(second.items).toHaveLength(20);
    expect(second).toMatchObject({ nextCursor: null, partial: false });
    const empty = await makeTeam(db, t.ownerUrl, 'search-empty');
    expect(await listContacts(db, owner(empty))).toEqual({
      items: [],
      nextCursor: null,
      partial: false,
    });
  });

  it('keeps its place when contacts are added or deleted between pages', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'search-moving');
    const made: Contact[] = [];
    for (let i = 0; i < 12; i += 1) {
      made.push(await createContact(db, owner(x), { phone: `+1212555${1000 + i}` }));
    }
    const first = await listContacts(db, owner(x), { limit: 5 });
    const added = await createContact(db, owner(x), { phone: '+12125559999' });
    const gone = first.items[0] as Contact;
    await deleteContact(db, owner(x), gone.id);
    const rest: Contact[] = [];
    let cursor = first.nextCursor;
    while (cursor !== null) {
      const page = await listContacts(db, owner(x), { limit: 5, cursor });
      rest.push(...page.items);
      cursor = page.nextCursor;
    }
    const seen = [...first.items, ...rest].map((c) => c.id);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).not.toContain(added.id);
    expect(new Set(seen)).toEqual(new Set(made.map((c) => c.id)));
    expect(rest.map((c) => c.id)).not.toContain(gone.id);
  });

  it('only ever shows contacts of the caller’s agency, even with a cursor made in another agency', async () => {
    const a = await listContacts(db, owner(A), { limit: 10 });
    const ownIds = new Set((await walkList(A, 100)).flat().map((c) => c.id));
    const b = await listContacts(db, owner(B), { limit: 100 });
    expect(b.items.every((c) => !ownIds.has(c.id))).toBe(true);
    // A's cursor, presented by B: structurally valid, and it only moves B around among B's own rows.
    const crossed = await listContacts(db, owner(B), {
      limit: 100,
      cursor: a.nextCursor as string,
    });
    expect(crossed.items.every((c) => !ownIds.has(c.id))).toBe(true);
  });
});

describe('K1: phone search', () => {
  it('narrows as more digits are typed, and finds one exact number', async () => {
    const e212 = await first(A, '212', 100);
    expect(e212).toHaveLength(60);
    expect(e212.every((c) => c.phone.startsWith('+1212'))).toBe(true);
    expect((await first(A, '(212) 555-00')).length).toBe(49);
    expect(await phones(A, '+1 212 555 0002')).toEqual(['+12125550002']);
    expect(await phones(A, '1-212-555-0002')).toEqual(['+12125550002']);
  });

  it('lists matches in phone order', async () => {
    const list = await phones(A, '415');
    expect(list).toEqual([...list].sort());
  });

  it('matches nothing for a number that is not there or has too many digits', async () => {
    expect(await phones(A, '212 555 9999')).toEqual([]);
    expect(await phones(A, '212555000299999')).toEqual([]);
  });

  it('is scoped to the agency: the same prefix in B gives only B’s contacts', async () => {
    const b = await first(B, '212', 100);
    expect(b).toHaveLength(15);
    const own = new Set(ids(await walk(B, '212', 100)));
    const a = new Set((await first(A, '212', 100)).map((c) => c.id));
    expect([...own].some((id) => a.has(id))).toBe(false);
  });

  it('does not show a soft-deleted number', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'search-phone-deleted');
    const made = await createContact(db, owner(x), { phone: '+13105550142' });
    expect(await phones(x, '310555')).toEqual(['+13105550142']);
    await deleteContact(db, owner(x), made.id);
    expect(await phones(x, '310555')).toEqual([]);
  });

  it('a short digit query (under 7 digits) also matches the text fields', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'search-digits-text');
    await seed(x, [
      { phone: '+12024550123' },
      { phone: '+13105550199', company: '2024 Roofing' },
      { phone: '+14155550123', company: 'Route 1999 Diner' },
    ]);
    const found = await first(x, '2024');
    expect(found.map((c) => c.phone)).toEqual(['+12024550123', '+13105550199']);
    expect(await phones(x, '1999')).toEqual(['+14155550123']);
  });
});

describe('K1: email search', () => {
  let x: Team;
  beforeAll(async () => {
    x = await makeTeam(db, t.ownerUrl, 'search-email');
    await seed(x, [
      { phone: '+12125550101', email: 'jane.doe@sunrise-roofing.test' },
      { phone: '+12125550102', email: 'doe.john@elsewhere.test' },
      { phone: '+12125550104', email: 'ab@cd.test', deleted: true },
    ]);
    // Through the service, which normalises the address (the table accepts only lower case).
    await createContact(db, owner(x), { phone: '+12125550103', email: 'Mixed.Case@Example.TEST' });
  });

  it('finds an address by a substring of the local part', async () => {
    expect((await first(x, 'doe')).map((c) => c.phone).sort()).toEqual([
      '+12125550101',
      '+12125550102',
    ]);
    expect(await phones(x, 'e.doe')).toEqual(['+12125550101']);
  });

  it('finds an address by its domain, with or without the @', async () => {
    expect(await phones(x, 'sunrise-roofing')).toEqual(['+12125550101']);
    expect(await phones(x, '@sunrise')).toEqual(['+12125550101']);
    expect(await phones(x, '@elsewhere.test')).toEqual(['+12125550102']);
  });

  it('puts addresses that start with the query first, then those that contain it, any case', async () => {
    expect(await phones(x, 'doe.john@')).toEqual(['+12125550102']);
    expect(await phones(x, 'MIXED.case@example')).toEqual(['+12125550103']);
    expect(await phones(x, 'jane.doe@')).toEqual(['+12125550101']);
    // "doe" starts one address and is inside another: the one it starts comes first.
    expect(await phones(x, 'doe')).toEqual(['+12125550102', '+12125550101']);
  });

  it('never returns a deleted contact', async () => {
    expect(await phones(x, 'ab@cd')).toEqual([]);
  });

  it('pages through addresses shared by several contacts exactly once', async () => {
    const y = await makeTeam(db, t.ownerUrl, 'search-email-pages');
    await fill(y, 230, 'same');
    await withClient(t.ownerUrl, (c) =>
      c.query("update contacts set email = 'shared@example.test' where agency_id = $1", [
        y.agencyId,
      ]),
    );
    for (const limit of [7, 50, 100]) {
      const all = ids(await walk(y, 'shared@example', limit));
      expect(all).toHaveLength(230);
      expect(new Set(all).size).toBe(230);
    }
  });
});

describe('K1: text search', () => {
  let x: Team;
  beforeAll(async () => {
    x = await makeTeam(db, t.ownerUrl, 'search-text');
    await seed(x, [
      {
        phone: '+12125550201',
        first: 'Maria',
        last: 'Gonzalez',
        company: 'Acme Roofing And Gutters',
      },
      { phone: '+12125550202', first: 'Mario', last: 'Rossi', company: 'Bella Pizza' },
      { phone: '+12125550203', first: 'Ann', last: 'Lee', company: 'Lee Gutters' },
      { phone: '+12125550204', first: 'Marianne', last: 'Gutierrez' },
      { phone: '+12125550205', first: 'Gone', last: 'Gutters', company: 'Gutters', deleted: true },
    ]);
  });

  it('finds a word in the middle of a company name', async () => {
    expect((await first(x, 'roofing')).map((c) => c.phone)).toEqual(['+12125550201']);
    expect((await first(x, 'gutters')).map((c) => c.phone).sort()).toEqual([
      '+12125550201',
      '+12125550203',
    ]);
  });

  it('finds a substring inside a word', async () => {
    expect((await first(x, 'ianne')).map((c) => c.phone)).toEqual(['+12125550204']);
    expect((await first(x, 'zale')).map((c) => c.phone)).toEqual(['+12125550201']);
  });

  it('requires every word, in any order and in any field', async () => {
    expect((await first(x, 'gonzalez gutters')).map((c) => c.phone)).toEqual(['+12125550201']);
    expect((await first(x, 'gutters maria')).map((c) => c.phone)).toEqual(['+12125550201']);
    expect(await first(x, 'maria rossi')).toEqual([]);
  });

  it('ranks an exact field first, then one that starts with it, then the rest', async () => {
    // "ann": Ann (the whole first name) before Marianne (contains it).
    expect((await first(x, 'ann')).map((c) => c.firstName)).toEqual(['Ann', 'Marianne']);
    // "mari": Maria and Mario start with it (word start), Marianne too; the order is deterministic.
    const mari = (await first(x, 'mari')).map((c) => c.firstName);
    expect(new Set(mari)).toEqual(new Set(['Maria', 'Mario', 'Marianne']));
  });

  it('does not show a deleted contact', async () => {
    expect((await first(x, 'gone')).length).toBe(0);
  });

  it('is scoped to the agency', async () => {
    expect(await first(B, 'gutters')).toEqual([]);
  });

  it('finds names however the query is cased or typed (all case folding is in SQL)', async () => {
    const u = await makeTeam(db, t.ownerUrl, 'search-unicode');
    await seed(u, [
      { phone: '+12125550301', first: 'İsmail' },
      { phone: '+12125550302', last: 'Müller' },
      { phone: '+12125550303', first: 'Łukasz' },
      { phone: '+12125550304', company: 'Straße Cafe' },
    ]);
    const cases: [string[], string][] = [
      [['İsmail', 'ismail', 'ISMAIL', 'İSMAİL', 'smail'], '+12125550301'],
      [['Müller', 'müller', 'MÜLLER', 'muller', 'MULLER', 'üll'], '+12125550302'],
      [['Łuk', 'łuk', 'ŁUK', 'luk', 'LUK'], '+12125550303'],
      [['Straße', 'straße', 'STRASSE', 'strasse', 'Strasse cafe', 'ße'], '+12125550304'],
    ];
    for (const [queries, phone] of cases) {
      for (const q of queries) {
        expect(
          (await first(u, q)).map((c) => c.phone),
          q,
        ).toEqual([phone]);
      }
    }
  });

  it('treats %, _ and \\ as ordinary characters', async () => {
    const u = await makeTeam(db, t.ownerUrl, 'search-meta');
    await seed(u, [
      { phone: '+12125550401', company: '100% Pure' },
      { phone: '+12125550402', company: 'a_b Supply' },
      { phone: '+12125550403', company: 'axb Supply' },
      { phone: '+12125550404', company: 'back\\slash Inc' },
      { phone: '+12125550405', company: 'backslash Inc' },
      { phone: '+12125550406', company: 'Plain Co' },
    ]);
    expect(await phones(u, '00% pu')).toEqual(['+12125550401']);
    // No word of 3 characters: only what STARTS with the query is searched, and the answer says so.
    expect(await searchContacts(db, owner(u), { q: '0% pu' })).toEqual({
      items: [],
      nextCursor: null,
      partial: true,
    });
    expect(await phones(u, '100% pu')).toEqual(['+12125550401']);
    expect(await phones(u, '%%')).toEqual([]);
    expect(await phones(u, 'a_b')).toEqual(['+12125550402']);
    expect(await phones(u, '_b sup')).toEqual(['+12125550402']);
    expect(await phones(u, 'a_')).toEqual(['+12125550402']);
    expect(await phones(u, 'k\\s')).toEqual(['+12125550404']);
  });
});

describe('K1: how a query is judged', () => {
  it('query_too_short: fewer than 2 characters (spaces not counted), not a phone prefix', async () => {
    for (const q of ['', ' ', 'a', ' a ', 'a   ', '1', '%']) {
      expect(await code(searchContacts(db, owner(A), { q })), JSON.stringify(q)).toBe(
        'query_too_short',
      );
    }
    for (const q of ['ab', 'a b', '12', '123', '@a']) {
      expect(await code(searchContacts(db, owner(A), { q })), q).toBe('ok');
    }
  });

  it('refuses a query that is too long, has NUL, a lone surrogate or a hidden character', async () => {
    for (const q of ['x'.repeat(201), 'a\u0000b', 'a\ud800b', 'ab​cd', 'ab\u0007cd', 'a\nb']) {
      expect(await code(searchContacts(db, owner(A), { q })), JSON.stringify(q)).toBe(
        'invalid_input',
      );
    }
  });

  it('accepts any number of words up to the length cap', async () => {
    expect(await code(searchContacts(db, owner(A), { q: 'ab cd ef gh ij kl' }))).toBe('ok');
    expect(await code(searchContacts(db, owner(A), { q: 'ab cd ef gh ij' }))).toBe('ok');
    const words = Array.from({ length: 66 }, (_, i) => String.fromCharCode(97 + (i % 26)) + 'q');
    expect(await code(searchContacts(db, owner(A), { q: words.join(' ') }))).toBe('ok');
  });

  it('refuses limits outside 1 to 100', async () => {
    for (const limit of [0, 101, -1, 1.5, Number.NaN]) {
      expect(await code(searchContacts(db, owner(A), { q: 'ab', limit })), String(limit)).toBe(
        'invalid_input',
      );
    }
  });

  it('refuses a cursor made for a different search, a forged one and garbage', async () => {
    const page = await searchContacts(db, owner(A), { q: 'filler', limit: 5 });
    const cursor = page.nextCursor as string;
    expect(await code(searchContacts(db, owner(A), { q: 'filler', limit: 5, cursor }))).toBe('ok');
    expect(await code(searchContacts(db, owner(A), { q: 'fille', limit: 5, cursor }))).toBe(
      'invalid_input',
    );
    const forge = (key: unknown): string => {
      const fake = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as Record<
        string,
        unknown
      >;
      fake.k = key;
      return Buffer.from(JSON.stringify(fake)).toString('base64url');
    };
    for (const key of [
      {},
      { s: 3 },
      {
        s: 2,
        t: 9,
        m: 1,
        c: '2026-01-01T00:00:00.000000Z',
        i: '3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b',
      },
      { s: 2, t: 1, m: 1, c: 'yesterday', i: '3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b' },
      { s: 2, t: 1, m: 1, c: '2026-01-01T00:00:00.000000Z', i: 'x' },
      { s: 1, p: "+1'; drop table contacts; --" },
      { s: 1, e: 5, i: 'x' },
      {
        s: 2,
        t: 1,
        m: 1,
        c: '2026-01-01T00:00:00.000000Z',
        i: '3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b',
        extra: 1,
      },
    ]) {
      expect(
        await code(searchContacts(db, owner(A), { q: 'filler', limit: 5, cursor: forge(key) })),
        JSON.stringify(key),
      ).toBe('invalid_input');
    }
  });
});

describe('K1: ranking and complete paging', () => {
  it('finds the exact match on page 1 among 7,000 rows that share its prefix', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'search-7000-exact');
    await fill(x, 7000, 'Annabel');
    // The oldest contact in the agency, so recency alone would put it last.
    await seed(x, [{ phone: '+13105550100', first: 'Ann' }]);
    await withClient(t.ownerUrl, (c) =>
      c.query(
        "update contacts set created_at = now() - interval '10 years' where agency_id = $1 and first_name = 'Ann'",
        [x.agencyId],
      ),
    );
    const page = await searchContacts(db, owner(x), { q: 'ann', limit: 10 });
    expect(page.items[0]?.phone).toBe('+13105550100');
    // More than 2,000 contacts hold "ann", so the part that looks inside words was cut short and says so; the
    // contacts that START with it are all there (next test).
    expect(page.partial).toBe(true);
    expect(page.nextCursor).not.toBeNull();
  }, 60_000);

  it('pages a 7,000-row result: every row exactly once, in a stable order', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'search-7000-paging');
    await fill(x, 7000, 'Pagename');
    const pages = await walk(x, 'pagename', 100);
    const all = ids(pages);
    expect(all).toHaveLength(7000);
    expect(new Set(all).size).toBe(7000);
    // Same query, other page size: the same sequence.
    expect(ids(await walk(x, 'pagename', 37))).toEqual(all);
  }, 120_000);

  it('partial: every contact that starts with the query is paged however many there are; inside words the search stops at 2,000 candidates and says so', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'search-cap');
    await fill(x, 10_050, 'Capname');
    const firstPage = await searchContacts(db, owner(x), { q: 'capname', limit: 100 });
    expect(firstPage.partial).toBe(true);
    // Complete: all 10,050 start with "capname" and every one is returned exactly once.
    const all = ids(await walk(x, 'capname', 100));
    expect(all).toHaveLength(10_050);
    expect(new Set(all).size).toBe(10_050);
    // Under the budget (1 + 10 + 100 + 1,000 + 51 contacts hold "capname1"): complete and not partial.
    const under = await searchContacts(db, owner(x), { q: 'capname1', limit: 100 });
    expect(under.partial).toBe(false);
    expect(ids(await walk(x, 'capname1', 100))).toHaveLength(1162);
    // Inside a word, over the budget: at most 2,000 are looked at, every one returned does match, none
    // twice, newest first, and every page says partial.
    const inside: Contact[] = [];
    let cursor: string | undefined;
    do {
      const page = await searchContacts(db, owner(x), {
        q: 'apname',
        limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      });
      expect(page.partial).toBe(true);
      inside.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(inside.length).toBeGreaterThan(0);
    expect(inside.length).toBeLessThanOrEqual(2001);
    expect(new Set(inside.map((c) => c.id)).size).toBe(inside.length);
    expect(inside.every((c) => c.firstName?.toLowerCase().includes('apname'))).toBe(true);
    const times = inside.map((c) => c.createdAt.getTime());
    expect(times).toEqual([...times].sort((p, q) => q - p));
    // Inside a word, under the budget: complete.
    const few = await searchContacts(db, owner(x), { q: 'apname1004', limit: 100 });
    expect(few.partial).toBe(false);
    expect(few.items.map((c) => c.firstName).sort()).toEqual(
      ['Capname1004', ...Array.from({ length: 10 }, (_, i) => `Capname1004${i}`)].sort(),
    );
  }, 240_000);

  it('orders contacts with identical created_at deterministically and pages them completely', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'search-ties');
    await fill(x, 1000, 'Tiename');
    await withClient(t.ownerUrl, (c) =>
      c.query("update contacts set created_at = '2026-01-01T00:00:00Z' where agency_id = $1", [
        x.agencyId,
      ]),
    );
    const a = ids(await walk(x, 'tiename', 33));
    expect(a).toHaveLength(1000);
    expect(new Set(a).size).toBe(1000);
    expect(ids(await walk(x, 'tiename', 100))).toEqual(a);
  }, 60_000);
});

describe('K1: the search function and who may call it', () => {
  const call = (c: import('pg').Client, q = 'filler') =>
    c.query<{ items: { id: string }[]; next_cursor: unknown; partial: boolean }>(
      'select * from app_contact_search($1, null, 50)',
      [q],
    );
  /** The contacts of the first page of a direct call. */
  const itemsOf = async (c: import('pg').Client, q: string, limit: number) =>
    (
      await c.query<{ items: { id: string }[] }>(
        'select items from app_contact_search($1, null, $2)',
        [q, limit],
      )
    ).rows[0]?.items ?? [];

  it('has the required shape: STABLE, SECURITY DEFINER, pinned search_path, EXECUTE for tt_app only', async () => {
    await withClient(t.ownerUrl, async (c) => {
      const { rows } = await c.query<{
        provolatile: string;
        prosecdef: boolean;
        proconfig: string[];
        pronargs: number;
        argtypes: string[];
        acl: string[] | null;
        owner: string;
        src: string;
      }>(
        `select provolatile, prosecdef, proconfig, pronargs, proargtypes::regtype[]::text[] as argtypes,
                proacl::text[] as acl, pg_get_userbyid(proowner) as owner, prosrc as src
           from pg_proc where proname = 'app_contact_search'`,
      );
      expect(rows).toHaveLength(1);
      const f = rows[0];
      expect(f?.provolatile).toBe('s');
      expect(f?.prosecdef).toBe(true);
      const sp = (f?.proconfig ?? []).find((x) => x.startsWith('search_path='));
      expect(sp?.endsWith('pg_temp')).toBe(true);
      // No argument names an agency, a user or a role: nothing to pass to read another agency.
      expect(f?.pronargs).toBe(3);
      expect(f?.argtypes).toEqual(['text', 'jsonb', 'integer']);
      // EXECUTE: the owner and tt_app; nobody else, and not PUBLIC.
      const grantees = (f?.acl ?? []).map((a) => a.split('=')[0]).sort();
      expect(grantees).toEqual(['', 'tt_app', f?.owner].sort().filter((g) => g !== ''));
      // It writes nothing: no data-changing statement in its body.
      expect(f?.src).not.toMatch(/\b(insert|update|delete|truncate|merge)\b/i);
    });
    for (const [role, expected] of [
      ['tt_app', true],
      ['tt_system', false],
      ['public', false],
    ] as const) {
      const r = await withClient(t.ownerUrl, (c) =>
        c.query<{ ok: boolean }>(
          role === 'public'
            ? "select has_function_privilege('public', 'app_contact_search(text,jsonb,integer)', 'execute') as ok"
            : `select has_function_privilege('${role}', 'app_contact_search(text,jsonb,integer)', 'execute') as ok`,
        ),
      );
      expect(r.rows[0]?.ok, role).toBe(expected);
    }
  });

  it('a member reads their own agency; a removed member, another agency’s member and no user read nothing', async () => {
    const gone = await makeUser(db, 'gone');
    await addMember(t.ownerUrl, A.agencyId, gone.userId, 'agent', 'removed');
    const outsider = B.owner.userId;
    const stranger = '00000000-0000-4000-8000-000000000000';
    await inTxAs(t.appUrl, A.agencyId, A.agent.userId, async (c) => {
      const result = await call(c);
      // One row whatever is found: the page and the two facts about the whole result.
      expect(result.rows).toHaveLength(1);
      expect(Object.keys(result.rows[0] ?? {})).toEqual(['items', 'next_cursor', 'partial']);
      expect(result.rows[0]?.items).toHaveLength(50);
    });
    for (const user of [gone.userId, outsider, stranger]) {
      await inTxAs(t.appUrl, A.agencyId, user, async (c) => {
        expect(await pgError(call(c)), user).toMatchObject({ code: 'TT001', message: 'forbidden' });
      });
    }
    // An empty user id without the system marker, and no agency at all.
    await inTx(
      t.appUrl,
      A.agencyId,
      async (c) => {
        await c.query("select set_config('app.user_id', '', true)");
        expect(await pgError(call(c))).toMatchObject({ message: 'forbidden' });
      },
      null,
    );
    await inTx(t.appUrl, null, async (c) => {
      expect(await pgError(call(c))).toMatchObject({ message: 'forbidden' });
    });
    await inTxAs(t.appUrl, '00000000-0000-4000-8000-000000000001', A.owner.userId, async (c) => {
      expect(await pgError(call(c))).toMatchObject({ message: 'forbidden' });
    });
  });

  it('cannot read another agency: B’s member in B sees only B, and a cursor naming A’s row leads nowhere', async () => {
    await inTxAs(t.appUrl, B.agencyId, B.owner.userId, async (c) => {
      const rows = await itemsOf(c, 'filler', 100);
      expect(rows).toHaveLength(30);
      const aIds = new Set(ids(await walkList(A, 100)));
      expect(rows.some((r) => aIds.has(r.id))).toBe(false);
    });
    // The function takes no agency or user argument: a four-argument call does not exist.
    await inTxAs(t.appUrl, B.agencyId, B.owner.userId, async (c) => {
      const aAgency = A.agencyId;
      expect(
        await pgError(
          c.query('select * from app_contact_search($1, null, 50, $2::uuid)', ['ab', aAgency]),
        ),
      ).toMatchObject({ code: '42883' });
    });
  });

  it('a forged system-actor marker reads only the agency named in the setting, and can write nothing', async () => {
    const sys = (agency: string, fn: (c: import('pg').Client) => Promise<void>) =>
      inTx(t.appUrl, agency, async (c) => {
        await c.query("select set_config('app.actor_kind', 'system', true)");
        await fn(c);
      });
    await sys(A.agencyId, async (c) => {
      const rows = await itemsOf(c, 'filler', 100);
      expect(rows).toHaveLength(100);
      const aIds = new Set(ids(await walkList(A, 100)));
      expect(rows.every((r) => aIds.has(r.id))).toBe(true);
    });
    await sys(B.agencyId, async (c) => {
      const rows = await itemsOf(c, 'filler', 100);
      expect(rows).toHaveLength(30);
    });
    // No writes: the marker grants read access only.
    await sys(A.agencyId, async (c) => {
      for (const sql of [
        "update contacts set company = 'hacked' where agency_id = $1",
        'delete from contacts where agency_id = $1',
        "insert into contacts (agency_id, phone_e164, source) values ($1, '+12125559999', 'manual')",
      ]) {
        const r = await tryQuery(c, sql, [A.agencyId]);
        expect(r.ok ? r.rowCount : 0, sql).toBe(0);
      }
      for (const sql of [
        "select app_contact_create('+12125559999', null, null, null, null, null, 'manual')",
        `select app_contact_update('${A.owner.userId}', '{}'::jsonb)`,
        `select app_contact_delete('${A.owner.userId}')`,
      ]) {
        const r = await tryQuery(c, sql);
        expect(r.ok, sql).toBe(false);
      }
    });
  });

  it('the application role cannot call the internal search functions', async () => {
    await inTxAs(t.appUrl, A.agencyId, A.owner.userId, async (c) => {
      for (const sql of [
        `select * from internal_contact_search_scan('${A.agencyId}', 0, 'a', 'b', 'a', '${A.agencyId}', 10)`,
        `select * from internal_contact_search_substring('${A.agencyId}', array['fil'], array['fil'], array['fil'], null, null, null, 10, 10)`,
        `select internal_contact_search_keys('${A.agencyId}', 0, array['fil'])`,
      ]) {
        await c.query('savepoint s');
        expect(await pgError(c.query(sql)), sql).toMatchObject({ code: '42501' });
        await c.query('rollback to savepoint s');
      }
    });
  });

  it('has none of the old prefix columns and indexes, and has the new ones', async () => {
    await withClient(t.ownerUrl, async (c) => {
      const cols = await c.query<{ column_name: string }>(
        `select column_name from information_schema.columns where table_name = 'contacts'`,
      );
      const names = cols.rows.map((r) => r.column_name);
      for (const gone of ['search_name', 'first_lc', 'last_lc', 'company_lc']) {
        expect(names, gone).not.toContain(gone);
      }
      // The generated search columns of the earlier designs are gone too: the indexes are on expressions.
      expect(names).not.toContain('search_doc');
      expect(names).not.toContain('search_key');
      const idx = await c.query<{ indexname: string; indexdef: string }>(
        `select indexname, indexdef from pg_indexes where tablename = 'contacts' order by 1`,
      );
      const byName = new Map(idx.rows.map((r) => [r.indexname, r.indexdef]));
      expect([...byName.keys()].sort()).toEqual(
        [
          'contacts_agency_created_idx',
          'contacts_agency_id_idx',
          'contacts_agency_phone_key',
          'contacts_created_by_idx',
          'contacts_deleted_at_idx',
          'contacts_pkey',
          'contacts_search_company_idx',
          'contacts_search_email_idx',
          'contacts_search_grams_idx',
          'contacts_search_last_idx',
          'contacts_search_name_idx',
        ].sort(),
      );
      expect(byName.get('contacts_agency_phone_key')).toMatch(/text_pattern_ops/);
      // Fix 8 and the tenant rule: every search btree leads with the agency, compares in the "C" collation
      // and holds live rows only; the substring index is a GIN whose every key carries the agency.
      for (const name of ['name', 'last', 'company', 'email']) {
        const def = byName.get(`contacts_search_${name}_idx`) ?? '';
        expect(def, name).toMatch(
          /USING btree \(agency_id, .*COLLATE "C".*, id\) WHERE \(*deleted_at IS NULL/,
        );
      }
      const grams = byName.get('contacts_search_grams_idx') ?? '';
      expect(grams).toMatch(
        /USING gin \(.*contact_search_tag\(agency_id, contact_search_shard\(id\)\).*COLLATE "C"/,
      );
      // Its live-row predicate is its own, so that no other index of the table applies to a probe (0021).
      expect(grams).toMatch(/WHERE contact_search_live\(deleted_at\)/);
      expect(grams).not.toMatch(/gin_trgm_ops/);
      const valid = await c.query<{ n: number }>(
        `select count(*)::int as n from pg_index where indrelid = 'contacts'::regclass and not indisvalid`,
      );
      expect(valid.rows[0]?.n).toBe(0);
    });
  });
});

describe('K6: ties on created_at', () => {
  it('the plain listing pages 1,000 contacts with an identical created_at exactly once, in a stable order', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'list-ties');
    await fill(x, 1000, 'Listtie');
    await withClient(t.ownerUrl, (c) =>
      c.query("update contacts set created_at = '2026-01-01T00:00:00Z' where agency_id = $1", [
        x.agencyId,
      ]),
    );
    const a = ids(await walkList(x, 33));
    expect(a).toHaveLength(1000);
    expect(new Set(a).size).toBe(1000);
    expect(ids(await walkList(x, 100))).toEqual(a);
  }, 60_000);
});
