import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createContact,
  createDatabase,
  deleteContact,
  encodeCursor,
  listContacts,
  type Contact,
  type ContactQuery,
  type Database,
} from '../src';
import {
  cleanupTestResources,
  createTenancyTestDatabase,
  type TenancyTestDatabase,
} from '../src/testing';
import { asActor, code, makeTeam, withClient, type Team } from './helpers';

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;
let A: Team;
let B: Team;

const owner = (team: Team) => asActor(team.owner.userId, team.agencyId);

/** Every page of a search, with the limit given, in order. */
async function walk(team: Team, q: string | undefined, limit: number): Promise<Contact[][]> {
  const pages: Contact[][] = [];
  let cursor: string | undefined;
  do {
    const page = await listContacts(db, owner(team), {
      ...(q === undefined ? {} : { q }),
      ...(cursor === undefined ? {} : { cursor }),
      limit,
    });
    pages.push(page.contacts);
    expect(page.hasMore).toBe(page.nextCursor !== null);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return pages;
}

const ids = (pages: Contact[][]): string[] => pages.flat().map((c) => c.id);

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
  it('lists newest first, 50 by default, with hasMore and no total', async () => {
    const page = await listContacts(db, owner(A));
    expect(page.contacts).toHaveLength(50);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toEqual(expect.any(String));
    expect(Object.keys(page).sort()).toEqual(['contacts', 'hasMore', 'nextCursor']);
    const times = page.contacts.map((c) => c.createdAt.getTime());
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  it.each([1, 7, 50, 100])(
    'walks every contact exactly once with a page size of %i',
    async (limit) => {
      const all = ids(await walk(A, undefined, limit));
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
    expect(second.contacts).toHaveLength(20);
    expect(second).toMatchObject({ hasMore: false, nextCursor: null });
    const empty = await makeTeam(db, t.ownerUrl, 'search-empty');
    expect(await listContacts(db, owner(empty))).toEqual({
      contacts: [],
      hasMore: false,
      nextCursor: null,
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
    const gone = first.contacts[0] as Contact;
    await deleteContact(db, owner(x), gone.id);
    const rest: Contact[] = [];
    let cursor = first.nextCursor;
    while (cursor !== null) {
      const page = await listContacts(db, owner(x), { limit: 5, cursor });
      rest.push(...page.contacts);
      cursor = page.nextCursor;
    }
    const seen = [...first.contacts, ...rest].map((c) => c.id);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).not.toContain(added.id);
    expect(new Set(seen)).toEqual(new Set(made.map((c) => c.id)));
    expect(rest.map((c) => c.id)).not.toContain(gone.id);
  });

  it('only ever shows contacts of the caller’s agency, even with a cursor made in another agency', async () => {
    const a = await listContacts(db, owner(A), { limit: 10 });
    const ownIds = new Set((await walk(A, undefined, 100)).flat().map((c) => c.id));
    const b = await listContacts(db, owner(B), { limit: 100 });
    expect(b.contacts.every((c) => !ownIds.has(c.id))).toBe(true);
    // A's cursor, presented by B: structurally valid, and it only moves B around among B's own rows.
    const crossed = await listContacts(db, owner(B), {
      limit: 100,
      cursor: a.nextCursor as string,
    });
    expect(crossed.contacts.every((c) => !ownIds.has(c.id))).toBe(true);
  });
});

describe('M2a: phone search', () => {
  it.each(['212', '(212)', '1-212', '+1 212', '1 (212) 555', '212.555', '+1212555'])(
    'finds the 212 numbers by the prefix %j, in phone order',
    async (q) => {
      const pages = await walk(A, q, 9);
      const all = pages.flat();
      expect(all).toHaveLength(60);
      expect(all.every((c) => c.phone.startsWith('+1212'))).toBe(true);
      const phones = all.map((c) => c.phone);
      expect(phones).toEqual([...phones].sort());
      expect(new Set(ids(pages)).size).toBe(60);
    },
  );

  it('narrows as more digits are typed, and finds one exact number', async () => {
    expect(
      (await listContacts(db, owner(A), { q: '212555000' })).contacts.map((c) => c.phone),
    ).toEqual(['+12125550002', '+12125550004', '+12125550006', '+12125550008']);
    const exact = await listContacts(db, owner(A), { q: '(415) 555-0003' });
    expect(exact.contacts.map((c) => c.firstName)).toEqual(['Filler3']);
  });

  it('matches nothing for a prefix no number can have, a number that is not there, or too many digits', async () => {
    for (const q of ['0', '011', '+1 0', '212 555 99999', '999']) {
      expect((await listContacts(db, owner(A), { q })).contacts, q).toEqual([]);
    }
  });

  it('is scoped to the agency: the same prefix in B gives only B’s contacts', async () => {
    const b = await walk(B, '212', 100);
    expect(b.flat()).toHaveLength(15);
    const aIds = new Set(ids(await walk(A, '212', 100)));
    expect(b.flat().every((c) => !aIds.has(c.id))).toBe(true);
  });

  it('does not show a soft-deleted number', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'search-deleted');
    const c1 = await createContact(db, owner(x), { phone: '+13105550141' });
    await createContact(db, owner(x), { phone: '+13105550142' });
    await deleteContact(db, owner(x), c1.id);
    expect((await listContacts(db, owner(x), { q: '310' })).contacts.map((c) => c.phone)).toEqual([
      '+13105550142',
    ]);
    expect((await listContacts(db, owner(x))).contacts).toHaveLength(1);
  });
});

describe('M2a: email search', () => {
  it('matches the start of the address, ignoring case, in address order', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'search-email');
    for (const [i, email] of [
      'ada.lovelace@example.test',
      'Ada.Byron@Example.test',
      'adam@example.test',
      'bob@example.test',
      'a_b@example.test',
      'axb@example.test',
    ].entries()) {
      await createContact(db, owner(x), { phone: `+1212555${2000 + i}`, email });
    }
    const emails = async (q: string): Promise<string[]> =>
      (await walk(x, q, 2)).flat().map((c) => c.email ?? '');
    expect(await emails('ada')).toEqual([]); // no @: this is a name search, not an address prefix
    expect(await emails('ada@')).toEqual([]);
    expect(await emails('ada.@')).toEqual([]);
    expect(await emails('ADA.')).toEqual([]);
    expect(await emails('ada.byron@ex')).toEqual(['ada.byron@example.test']);
    expect(await emails('Ada.Lovelace@')).toEqual(['ada.lovelace@example.test']);
    expect(await emails('a_b@')).toEqual(['a_b@example.test']); // _ is a letter, not a wildcard
    expect(await emails('a%@')).toEqual([]); // % is a letter, not a wildcard
    expect(await emails('@example.test')).toEqual([]);
  });

  it('pages through addresses shared by several contacts exactly once', async () => {
    const all = (await walk(A, 'filler@d', 4)).flat();
    expect(all).toHaveLength(120);
    const emails = all.map((c) => c.email ?? '');
    expect(emails).toEqual([...emails].sort());
    expect(new Set(all.map((c) => c.id)).size).toBe(all.length);
    // The same address on several contacts is allowed (only phones are unique) and paged correctly.
    const x = await makeTeam(db, t.ownerUrl, 'search-sharedmail');
    for (let i = 0; i < 9; i += 1) {
      await createContact(db, owner(x), {
        phone: `+1212555${3000 + i}`,
        email: 'team@shared.test',
      });
    }
    const shared = ids(await walk(x, 'team@', 2));
    expect(shared).toHaveLength(9);
    expect(new Set(shared).size).toBe(9);
  });
});

describe('M2a: name and company search', () => {
  let x: Team;
  beforeAll(async () => {
    x = await makeTeam(db, t.ownerUrl, 'search-names');
    const people: [string, string, string | undefined][] = [
      ['Ada', 'Lovelace', 'Analytical Engines'],
      ['Adam', 'Smith', 'Wealth Co'],
      ['Annabel', 'Smith', undefined],
      ['Ann', 'Smith', undefined],
      ['Anna', 'Smithers', undefined],
      ['Bob', 'Ross', 'Happy Trees'],
      ['José', 'Álvarez', 'Café Álvarez'],
    ];
    for (const [i, [firstName, lastName, company]] of people.entries()) {
      await createContact(db, owner(x), {
        phone: `+1212555${4000 + i}`,
        firstName,
        lastName,
        ...(company === undefined ? {} : { company }),
      });
    }
  });

  const names = async (q: string): Promise<string[]> =>
    (await walk(x, q, 2)).flat().map((c) => `${c.firstName} ${c.lastName}`);

  it('matches the start of the first name, last name or company, any case, every term required', async () => {
    expect(await names('love')).toEqual(['Ada Lovelace']);
    expect(await names('LOVELACE')).toEqual(['Ada Lovelace']);
    expect((await names('smi')).sort()).toEqual(
      ['Adam Smith', 'Ann Smith', 'Anna Smithers', 'Annabel Smith'].sort(),
    );
    expect(await names('ada love')).toEqual(['Ada Lovelace']);
    expect(await names('love ada')).toEqual(['Ada Lovelace']);
    expect(await names('analytical')).toEqual(['Ada Lovelace']);
    expect(await names('happy')).toEqual(['Bob Ross']);
    expect(await names('ada ross')).toEqual([]);
    expect(await names('zzz')).toEqual([]);
  });

  it('does not match the middle of a word: this is a prefix search', async () => {
    expect(await names('ovelace')).toEqual([]);
  });

  it('ranks the most similar first, and pages through the ranking exactly once', async () => {
    // The expected order comes from a separate query: the same matches, ordered by similarity.
    const expected = await withClient(t.ownerUrl, (c) =>
      c.query<{ name: string }>(
        `select first_name || ' ' || last_name as name from contacts
          where agency_id = $1 and deleted_at is null
            and (first_lc like 'ann%' or last_lc like 'ann%' or company_lc like 'ann%')
            and (first_lc like 'smith%' or last_lc like 'smith%' or company_lc like 'smith%')
          order by round(similarity(search_name, 'ann smith')::numeric, 4) desc, id`,
        [x.agencyId],
      ),
    );
    expect(expected.rows).toHaveLength(3);
    const ranked = await names('Ann Smith');
    expect(ranked).toEqual(expected.rows.map((r) => r.name));
    expect(ranked[0]).toBe('Ann Smith');
    const all = ids(await walk(x, 'smi', 1));
    expect(all).toHaveLength(4);
    expect(new Set(all).size).toBe(4);
  });

  it('handles accented letters and quotes without errors', async () => {
    expect(await names('josé')).toEqual(['José Álvarez']);
    expect(await names("o'brien")).toEqual([]);
    expect(await names('50% off_sale')).toEqual([]);
  });
});

describe('M2a: bad cursors, limits and queries are 400-class domain errors', () => {
  it('refuses a cursor made for a different search, a forged one and garbage', async () => {
    const list = await listContacts(db, owner(A), { limit: 5 });
    const cursor = list.nextCursor as string;
    expect(await code(listContacts(db, owner(A), { q: '212', cursor }))).toBe('invalid_input');
    expect(await code(listContacts(db, owner(A), { q: 'filler', cursor }))).toBe('invalid_input');
    const phoneCursor = encodeCursor({ kind: 'phone', prefix: '+1212' } as ContactQuery, {
      kind: 'phone',
      phone: '+12125550002',
    });
    expect(await code(listContacts(db, owner(A), { cursor: phoneCursor }))).toBe('invalid_input');
    expect(await code(listContacts(db, owner(A), { q: '415', cursor: phoneCursor }))).toBe(
      'invalid_input',
    );
    for (const bad of ['', 'x', '!!!!', 'e30', cursor.slice(0, -4), `${cursor}A`]) {
      const outcome = await code(listContacts(db, owner(A), { cursor: bad }));
      expect(['invalid_input', 'ok'], bad).toContain(outcome);
    }
    expect(await code(listContacts(db, owner(A), { cursor: 'not a cursor!' }))).toBe(
      'invalid_input',
    );
  });

  it('refuses limits outside 1 to 100 and queries with NUL, lone surrogates or only short words', async () => {
    for (const limit of [0, -1, 101, 1.5, Number.NaN]) {
      expect(await code(listContacts(db, owner(A), { limit })), String(limit)).toBe(
        'invalid_input',
      );
    }
    for (const q of ['ab', 'a\u0000bc', 'abc\ud800', 'x'.repeat(101)]) {
      expect(await code(listContacts(db, owner(A), { q })), JSON.stringify(q)).toBe(
        'invalid_input',
      );
    }
    expect(await code(listContacts(db, owner(A), { limit: 100 }))).toBe('ok');
    expect(await code(listContacts(db, owner(A), { limit: 1 }))).toBe('ok');
  });
});
