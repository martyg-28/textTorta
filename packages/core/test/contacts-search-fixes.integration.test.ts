import { copyFile, mkdir, mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, DomainError, searchContacts, type Database } from '../src';
import { StatementTimeoutError } from '../src/db/errors';
import { migrate } from '../src/migrate';
import {
  cleanupTestResources,
  createTenancyTestDatabase,
  createTestDatabase,
  type TenancyTestDatabase,
  type TestDatabase,
} from '../src/testing';
import { asActor, code, inTx, makeTeam, pgError, withClient, type Team } from './helpers';

const dbs: (TenancyTestDatabase | TestDatabase)[] = [];
const dirs: string[] = [];
let t: TenancyTestDatabase;
let db: Database;
let A: Team;

beforeAll(async () => {
  t = await createTenancyTestDatabase();
  dbs.push(t);
  db = await createDatabase(
    { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
    { max: 4 },
  );
  A = await makeTeam(db, t.ownerUrl, 'fixes-a');
});

afterAll(async () => {
  await db.close();
  await cleanupTestResources(dbs, dirs);
});

const owner = (team: Team) => asActor(team.owner.userId, team.agencyId);

async function seed(
  team: Team,
  rows: { phone: string; first?: string; last?: string; company?: string; email?: string }[],
): Promise<void> {
  await withClient(t.ownerUrl, async (c) => {
    for (const r of rows) {
      await c.query(
        `insert into contacts (agency_id, phone_e164, first_name, last_name, company, email, source, created_by)
         values ($1, $2, $3, $4, $5, $6, 'manual', $7)`,
        [
          team.agencyId,
          r.phone,
          r.first ?? null,
          r.last ?? null,
          r.company ?? null,
          r.email ?? null,
          team.owner.userId,
        ],
      );
    }
  });
}

const found = async (team: Team, q: string): Promise<string[]> =>
  (await searchContacts(db, owner(team), { q })).items.map((c) => c.phone);

const phones = found;

/** The phones of every page of a search, with the page size given, in order. */
async function walk(team: Team, q: string, limit: number): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await searchContacts(db, owner(team), {
      q,
      limit,
      ...(cursor === undefined ? {} : { cursor }),
    });
    out.push(...page.items.map((c) => c.phone));
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return out;
}

describe('F2: a search that runs past its own short timeout', () => {
  it('F2: a cancelled search is DomainError search_timeout, with no partial data', async () => {
    const team = await makeTeam(db, t.ownerUrl, 'fixes-timeout');
    await withClient(t.ownerUrl, (c) =>
      c.query(
        `insert into contacts (agency_id, phone_e164, first_name, source, created_by, created_at)
         select $1, '+1212' || (220 + n / 10000)::text || lpad((n % 10000)::text, 4, '0'),
                'Zed' || n, 'manual', $2, clock_timestamp() - make_interval(secs => n)
           from generate_series(1, 30000) n`,
        [team.agencyId, team.owner.userId],
      ),
    );
    let failure: unknown;
    try {
      // 5 ms: the statements that open the transaction take a fraction of a millisecond, the search of
      // 30,000 matches some tens (it checks 2,000 candidates), so it is the search that is cancelled.
      await searchContacts(db, owner(team), { q: 'zed' }, { statementTimeoutMs: 5 });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(DomainError);
    expect((failure as DomainError).code).toBe('search_timeout');
    // The same search with the default budget works and the pool is still usable.
    const page = await searchContacts(db, owner(team), { q: 'zed', limit: 5 });
    expect(page.items).toHaveLength(5);
  });

  it('F2: other failures of a search are not turned into search_timeout', async () => {
    expect(await code(searchContacts(db, owner(A), { q: 'x' }))).toBe('query_too_short');
  });

  it('fix 3: a timeout of another statement of the transaction stays database_timeout, not search_timeout', async () => {
    // The transaction itself (its set-up statements, its COMMIT) reports the timeout: the search did not.
    const timedOutElsewhere = {
      withTenantRetry: () => Promise.reject(new StatementTimeoutError()),
    } as unknown as Database;
    const failure: unknown = await searchContacts(timedOutElsewhere, owner(A), {
      q: 'smith',
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(StatementTimeoutError);
    expect(failure).not.toBeInstanceOf(DomainError);
  });
});

describe('F8 / D2: more than five words', () => {
  it('F8: any number of words is accepted (the prefix part takes the whole query)', async () => {
    for (const q of [
      'aa bb cc dd ee ff',
      'aa bb cc dd ee',
      'aa aa aa aa aa aa aa',
      'ex ex ex ex ex ex bb cc dd ee',
      '. . . . . . .',
      'aa bb cc dd ee aa ff',
    ]) {
      expect(await code(searchContacts(db, owner(A), { q })), q).toBe('ok');
    }
  });

  it('D2: a company of seven words is found by its full name, and by all its words in any order', async () => {
    const u = await makeTeam(db, t.ownerUrl, 'fix-d2');
    const company = 'The Law Offices of Smith and Associates';
    await seed(u, [
      { phone: '+12125550601', company },
      { phone: '+12125550602', company: 'The Law Offices of Smith' },
    ]);
    expect(await phones(u, company)).toEqual(['+12125550601']);
    expect(await phones(u, company.toUpperCase())).toEqual(['+12125550601']);
    expect(await phones(u, 'associates smith offices law the and')).toEqual(['+12125550601']);
    // Every word is checked, not only the first five or the ones the index was asked for.
    expect(await phones(u, 'associates smith offices law the and zzz')).toEqual([]);
    expect(await phones(u, 'the law offices of smith zq')).toEqual([]);
  });
});

describe('D1: a query of digits also searches the text fields', () => {
  let u: Team;
  beforeAll(async () => {
    u = await makeTeam(db, t.ownerUrl, 'fix-d1');
    await seed(u, [
      { phone: '+17025551234', first: 'Phone', last: 'Owner' },
      { phone: '+12125550611', email: '7025551234@txt.example' },
      { phone: '+12125550612', company: '8675309000 Holdings' },
      { phone: '+12125550613', company: '702-555-1234 Movers' },
      { phone: '+12125550614', first: '7025551234' },
      { phone: '+12125550615', company: 'Call 7025551234 Now' },
    ]);
  });

  it('D1: the number first, then every field that starts with the digits, then digits inside', async () => {
    const want = ['+17025551234', '+12125550614', '+12125550611', '+12125550615'];
    expect(await phones(u, '7025551234')).toEqual(want);
    expect(await phones(u, '8675309000')).toEqual(['+12125550612']);
    expect(await phones(u, '86753090')).toEqual(['+12125550612']);
    expect(await walk(u, '7025551234', 1)).toEqual(want);
  });

  it('D1: a punctuated number is searched as typed and as its digits, each contact once', async () => {
    const want = ['+17025551234', '+12125550613', '+12125550614', '+12125550611', '+12125550615'];
    expect(await phones(u, '702-555-1234')).toEqual(want);
    for (const limit of [1, 2, 3]) {
      expect(await walk(u, '702-555-1234', limit), String(limit)).toEqual(want);
    }
    expect(await phones(u, '(702) 555-1234')).toEqual([
      '+17025551234',
      '+12125550614',
      '+12125550611',
      '+12125550615',
    ]);
  });
});

describe('D3: runs of white space are one space, stored or typed', () => {
  it('D3: "AB  CO" is found by one space or two, at the start and inside', async () => {
    const u = await makeTeam(db, t.ownerUrl, 'fix-d3');
    await seed(u, [
      { phone: '+12125550621', company: 'AB  CO' },
      { phone: '+12125550622', first: 'Mary   Jo', last: 'Van   Dyke' },
    ]);
    for (const q of ['AB  CO', 'AB CO', 'ab     co', 'ab c']) {
      expect(await phones(u, q), q).toEqual(['+12125550621']);
    }
    for (const q of ['mary jo van dyke', 'Mary  Jo  Van', 'van dyke']) {
      expect(await phones(u, q), q).toEqual(['+12125550622']);
    }
  });
});

describe('D6: a full 200-character value can be typed', () => {
  it('D6: company and email of up to 200 characters are found; 201 characters are refused', async () => {
    const u = await makeTeam(db, t.ownerUrl, 'fix-d6');
    const company = 'Consolidated Holdings '.repeat(10).slice(0, 199) + 'z';
    const email = `${'a'.repeat(60)}@${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(12)}.test`;
    expect([company.length, email.length]).toEqual([200, 200]);
    await seed(u, [
      { phone: '+12125550631', company },
      { phone: '+12125550632', email },
      { phone: '+12125550633', company: `${company.slice(0, 199)}y` },
    ]);
    expect(await phones(u, company)).toEqual(['+12125550631']);
    expect(await phones(u, email)).toEqual(['+12125550632']);
    expect(await code(searchContacts(db, owner(u), { q: `${company}x` }))).toBe('invalid_input');
    await inTx(
      t.appUrl,
      u.agencyId,
      async (c) => {
        const e = await pgError(
          c.query('select * from app_contact_search($1, null, 10)', [`${company}x`]),
        );
        expect(e).toMatchObject({ code: 'TT001', message: 'invalid_input' });
      },
      u.owner.userId,
    );
  });
});

describe('F7: a malformed context is forbidden, never a raw cast error', () => {
  const calls: [string, string, unknown[]][] = [
    ['app_contact_search', 'select * from app_contact_search($1, null, 10)', ['smith']],
    ['app_contact_delete', 'select app_contact_delete($1::uuid)', [crypto.randomUUID()]],
    ['app_rename_agency', 'select app_rename_agency($1)', ['New name']],
    ['app_audit_append', 'select app_audit_append($1)', ['contact.create']],
  ];

  it.each(calls)('F7: %s with a malformed app.user_id raises forbidden', async (_n, sql, args) => {
    await inTx(
      t.appUrl,
      A.agencyId,
      async (c) => {
        const e = await pgError(c.query(sql, args));
        expect(e).toMatchObject({ code: 'TT001', message: 'forbidden' });
      },
      'zzz',
    );
  });

  it.each(calls)(
    'F7: %s with a malformed app.agency_id raises forbidden',
    async (_n, sql, args) => {
      await inTx(
        t.appUrl,
        'not-a-uuid',
        async (c) => {
          const e = await pgError(c.query(sql, args));
          expect(e).toMatchObject({ code: 'TT001', message: 'forbidden' });
        },
        A.owner.userId,
      );
    },
  );

  it('F7: an empty context is forbidden too, and a well-formed one still works', async () => {
    await inTx(t.appUrl, null, async (c) => {
      expect(
        await pgError(c.query('select * from app_contact_search($1, null, 10)', ['smith'])),
      ).toMatchObject({ code: 'TT001', message: 'forbidden' });
    });
    await inTx(
      t.appUrl,
      A.agencyId,
      async (c) => {
        const r = await c.query('select * from app_contact_search($1, null, 10)', ['smith']);
        expect(r.rows).toEqual([{ items: [], next_cursor: null, partial: false }]);
      },
      A.owner.userId,
    );
  });
});

describe('F6: typographic apostrophes and full-width letters fold', () => {
  it('F6: the fold function drops every apostrophe, applies the compatibility forms and keeps the old folds', async () => {
    const cases: [string, string][] = [
      ['O’Brien', 'obrien'],
      ['O‘Brien', 'obrien'],
      ['OʼBrien', 'obrien'],
      ['O＇Brien', 'obrien'],
      ["O'Brien", 'obrien'],
      ['OBrien', 'obrien'],
      ['Œuvre Æther', 'oeuvre aether'],
      ['ﬁnch', 'finch'],
      ['Zoë Ångström', 'zoe angstrom'],
      ['ＳＭＩＴＨ', 'smith'],
      ['İstanbul', 'istanbul'],
      ['ırmak', 'irmak'],
      ['Straße', 'strasse'],
      ['Łukasz', 'lukasz'],
      ['Müller', 'muller'],
    ];
    await withClient(t.ownerUrl, async (c) => {
      for (const [input, want] of cases) {
        const r = await c.query<{ f: string }>('select contact_search_fold($1) as f', [input]);
        expect(r.rows[0]?.f, JSON.stringify(input)).toBe(want);
      }
    });
  });

  it('F6: a curly apostrophe finds a straight one and the reverse, and so does no apostrophe at all (fix 9)', async () => {
    const team = await makeTeam(db, t.ownerUrl, 'fixes-fold');
    await seed(team, [
      { phone: '+12125550101', last: 'O’Hara' },
      { phone: '+12125550102', last: "O'Neil" },
      { phone: '+12125550103', last: 'ＳＭＩＴＨ' },
      { phone: '+12125550104', last: 'Smith' },
    ]);
    expect(await found(team, "o'hara")).toEqual(['+12125550101']);
    expect(await found(team, 'o’hara')).toEqual(['+12125550101']);
    expect(await found(team, 'o＇neil')).toEqual(['+12125550102']);
    expect((await found(team, 'smith')).sort()).toEqual(['+12125550103', '+12125550104']);
    expect((await found(team, 'ＳＭＩＴＨ')).sort()).toEqual(['+12125550103', '+12125550104']);
    // Fix 9: the apostrophe is dropped on both sides, so every spelling finds every other.
    expect(await found(team, 'ohara')).toEqual(['+12125550101']);
    expect(await found(team, 'OHARA')).toEqual(['+12125550101']);
    await seed(team, [
      { phone: '+12125550105', last: 'OBrien' },
      { phone: '+12125550106', last: "O'Brien" },
      { phone: '+12125550107', last: 'O’Brien' },
    ]);
    const all = ['+12125550105', '+12125550106', '+12125550107'];
    for (const q of ['obrien', "o'brien", 'o’brien', 'O＇BRIEN', "o'bri", 'obri']) {
      expect((await found(team, q)).sort(), q).toEqual(all);
    }
    // Inside a word too (the best-effort part): "brien" is in all three.
    expect((await found(team, 'brien')).sort()).toEqual(all);
  });

  it('fix 9: full-width digits and brackets are a phone search, like the ASCII ones', async () => {
    const team = await makeTeam(db, t.ownerUrl, 'fixes-fullwidth');
    await seed(team, [
      { phone: '+12125550111', last: 'Digits' },
      { phone: '+12125550112', company: 'Unit 212555' },
      { phone: '+14155550113', last: 'Other' },
    ]);
    for (const q of [
      '212555',
      '２１２５５５',
      '（２１２）５５５',
      '(212) 555',
      '+1 212 555',
      '＋１　２１２　５５５',
    ]) {
      // The two numbers that start with it, in number order; the company that holds the digits is one of them.
      expect(await found(team, q), q).toEqual(['+12125550111', '+12125550112']);
    }
    expect(await found(team, '２１２５５５０１１１')).toEqual(['+12125550111']);
    // Fewer than 7 digits also search the text: "212555" inside a company of a contact with another number.
    await seed(team, [{ phone: '+14155550114', company: 'Suite ２１２５５５' }]);
    expect(await found(team, '２１２５５５')).toEqual([
      '+12125550111',
      '+12125550112',
      '+14155550114',
    ]);
  });

  it('upgrade: migrating a populated database from the bounded search to the tiered search keeps every contact findable', async () => {
    const src = path.resolve(__dirname, '../../../db/migrations');
    const dir = await mkdtemp(path.join(tmpdir(), 'tt-mig15-'));
    dirs.push(dir);
    await mkdir(dir, { recursive: true });
    for (const f of (await readdir(src)).filter((n) => n < '0021')) {
      await copyFile(path.join(src, f), path.join(dir, f));
    }
    const mig = await createTestDatabase();
    dbs.push(mig);
    const first = await migrate({ databaseUrl: mig.url, dir });
    expect(first.applied.at(-1)).toBe('0020_contact_search_bounded.sql');
    const ids = await withClient(mig.url, async (c) => {
      const u = await c.query<{ id: string }>(
        `insert into users (auth_subject, email) values ('sub-f6', 'f6@example.test') returning id`,
      );
      await c.query('begin');
      const a = await c.query<{ id: string }>(
        `insert into agencies (name, slug) values ('F6 agency', 'f6-agency') returning id`,
      );
      await c.query(
        `insert into memberships (agency_id, user_id, role, status) values ($1, $2, 'owner', 'active')`,
        [a.rows[0]?.id, u.rows[0]?.id],
      );
      await c.query('commit');
      for (const [i, last] of ['O’Hara', 'ＳＭＩＴＨ', 'Smith'].entries()) {
        await c.query(
          `insert into contacts (agency_id, phone_e164, last_name, source, created_by)
           values ($1, $2, $3, 'manual', $4)`,
          [a.rows[0]?.id, `+1212555020${i}`, last, u.rows[0]?.id],
        );
      }
      return { agency: a.rows[0]?.id as string, user: u.rows[0]?.id as string };
    });
    const before = await withClient(mig.url, async (c) => {
      await c.query('begin');
      await c.query(
        "select set_config('app.agency_id', $1, true), set_config('app.user_id', $2, true)",
        [ids.agency, ids.user],
      );
      const r = await c.query("select * from app_contact_search('smith', null, 10)");
      await c.query('rollback');
      return r.rowCount;
    }).catch(() => -1);
    // The search before the upgrade (one row per contact) finds both spellings.
    expect(before).toBe(2);
    // The database has a user by now, so migration 0034 needs the issuer to bind it to.
    const second = await migrate({
      databaseUrl: mig.url,
      dir: src,
      authIssuer: 'https://issuer.test',
    });
    expect(second.applied).toEqual([
      '0021_contact_search_keys.sql',
      '0022_contact_search_indexes.sql',
      '0023_contact_search_tiered.sql',
      '0030_messaging_tables.sql',
      '0031_messaging_functions.sql',
      '0032_messaging_system_functions.sql',
      '0033_messaging_audit_actions.sql',
      '0034_users_auth_issuer.sql',
    ]);
    const after = await withClient(mig.url, async (c) => {
      await c.query('begin');
      await c.query(
        "select set_config('app.agency_id', $1, true), set_config('app.user_id', $2, true)",
        [ids.agency, ids.user],
      );
      const out: Record<string, number> = {};
      for (const q of ["o'hara", 'ohara', 'smith', 'mit', '212555']) {
        const r = await c.query<{ n: number }>(
          'select jsonb_array_length(items) as n from app_contact_search($1, null, 10)',
          [q],
        );
        out[q] = r.rows[0]?.n ?? -1;
      }
      await c.query('rollback');
      return out;
    });
    expect(after).toEqual({ "o'hara": 1, ohara: 1, smith: 2, mit: 2, '212555': 3 });
    // A contact written after the upgrade is indexed by the new indexes and found by prefix and by substring.
    const fresh = await withClient(mig.url, async (c) => {
      await c.query(
        `insert into contacts (agency_id, phone_e164, last_name, source, created_by)
         values ($1, '+12125550209', 'Smithers', 'manual', $2)`,
        [ids.agency, ids.user],
      );
      await c.query('begin');
      await c.query(
        "select set_config('app.agency_id', $1, true), set_config('app.user_id', $2, true)",
        [ids.agency, ids.user],
      );
      const r = await c.query<{ a: number; b: number }>(
        `select (select jsonb_array_length(items) from app_contact_search('smith', null, 10)) as a,
                (select jsonb_array_length(items) from app_contact_search('ithers', null, 10)) as b`,
      );
      await c.query('rollback');
      return r.rows[0];
    });
    expect(fresh).toEqual({ a: 3, b: 1 });
  });
});
