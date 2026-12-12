import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerAgency, renameAgency, type Database } from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import {
  code,
  inTxAs,
  makeTeam,
  makeUser,
  newTenancyDb,
  pgError,
  tryQuery,
  unique,
  withClient,
} from './helpers';

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;

beforeAll(async () => {
  ({ t, db } = await newTenancyDb(dbs));
});

afterAll(async () => {
  await db.close();
  await cleanupTestResources(dbs, []);
});

/** Names that render as nothing: separators, format characters and blank-rendering characters. */
const INVISIBLE_ONLY: ReadonlyArray<readonly [string, string]> = [
  ['U+00A0 no-break space', ' '],
  ['U+00AD soft hyphen', '­'],
  ['U+034F combining grapheme joiner', '͏'],
  ['U+061C arabic letter mark', '؜'],
  ['U+115F hangul choseong filler', 'ᅟ'],
  ['U+1680 ogham space mark', ' '],
  ['U+180E mongolian vowel separator', '᠎'],
  ['U+2000..U+200A spaces', '           '],
  ['U+200B zero width space', '​'],
  ['U+200C..U+200F joiners and marks', '‌‍‎‏'],
  ['U+2028 and U+2029 separators', '  '],
  ['U+202A..U+202F embedding controls and narrow space', '‪‫‬‭‮ '],
  ['U+205F medium mathematical space', ' '],
  ['U+2060 word joiner', '⁠'],
  ['U+2061..U+2064 invisible operators', '⁡⁢⁣⁤'],
  ['U+2066..U+206F isolates and deprecated format', '⁦⁧⁨⁩⁪⁯'],
  ['U+2800 braille blank', '⠀'],
  ['U+3000 ideographic space', '　'],
  ['U+3164 hangul filler', 'ㅤ'],
  ['U+FE0F variation selector', '️'],
  ['U+FEFF byte order mark', '﻿'],
  ['U+FFA0 halfwidth hangul filler', 'ﾠ'],
  ['U+0085 next line (C1 control)', '\u0085'],
  ['U+1D173 musical symbol begin beam', '\u{1d173}'],
  ['U+E0041 tag latin capital letter a', '\u{e0041}'],
  ['a mix of all of them', '  ​﻿⁠\t　⠀\n'],
];

const VISIBLE: ReadonlyArray<readonly [string, string]> = [
  ['a letter between invisible characters', '​A​'],
  ['non-Latin letters', '日本語 代理店'],
  ['emoji', '\u{1f382} Torta'],
  ['a zero width joiner inside a word', 'Ac‍me'],
];

const agencyName = async (agencyId: string): Promise<string | undefined> =>
  (
    await withClient(t.ownerUrl, (c) =>
      c.query<{ name: string }>('select name from agencies where id = $1', [agencyId]),
    )
  ).rows[0]?.name;

describe('invisible-only agency names (issue #6)', () => {
  it.each(INVISIBLE_ONLY)('system_create_agency and registerAgency reject %s', async (_, name) => {
    const owner = await makeUser(db, 'inv-create');
    const slug = unique('inv').toLowerCase();
    expect(await code(registerAgency(db, { userId: owner.userId, name, slug }))).toBe(
      'invalid_input',
    );
    expect(await code(db.system.createAgency({ userId: owner.userId, name, slug }))).toBe(
      'invalid_input',
    );
    const r = await withClient(t.ownerUrl, (c) =>
      c.query('select 1 from agencies where slug = $1', [slug]),
    );
    expect(r.rowCount).toBe(0);
  });

  it.each(INVISIBLE_ONLY)(
    'app_rename_agency (service and raw function as tt_app) rejects %s',
    async (_, name) => {
      const x = await makeTeam(db, t.ownerUrl, 'inv-rename');
      const before = await agencyName(x.agencyId);
      expect(
        await code(renameAgency(db, { userId: x.owner.userId, agencyId: x.agencyId }, name)),
      ).toBe('invalid_input');
      const raw = await inTxAs(t.appUrl, x.agencyId, x.owner.userId, (c) =>
        tryQuery(c, 'select app_rename_agency($1)', [name]),
      );
      expect(raw).toMatchObject({ ok: false, code: 'TT001', message: 'invalid_input' });
      expect(await agencyName(x.agencyId)).toBe(before);
    },
  );

  it.each(INVISIBLE_ONLY)(
    'the table CHECK rejects %s, even for the owner role',
    async (_, name) => {
      const err = await pgError(
        withClient(t.ownerUrl, (c) =>
          c.query('insert into agencies (name, slug) values ($1, $2)', [
            name,
            unique('chk').toLowerCase(),
          ]),
        ),
      );
      expect(err).toMatchObject({ code: '23514' });
    },
  );

  it('the CHECK also rejects an update of an existing agency to an invisible name', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'inv-update');
    const err = await pgError(
      withClient(t.ownerUrl, (c) =>
        c.query('update agencies set name = $1 where id = $2', ['​​', x.agencyId]),
      ),
    );
    expect(err.code).toBe('23514');
  });

  it.each(VISIBLE)('still accepts %s', async (_, name) => {
    const owner = await makeUser(db, 'inv-ok');
    const id = await registerAgency(db, {
      userId: owner.userId,
      name,
      slug: unique('ok').toLowerCase(),
    });
    expect(await agencyName(id)).toBe(name);
    await renameAgency(db, { userId: owner.userId, agencyId: id }, `${name} 2`);
    expect(await agencyName(id)).toBe(`${name} 2`);
  });
});

describe('H6: bidirectional control characters in agency names', () => {
  const BIDI = ['‪', '‫', '‬', '‭', '‮', '⁦', '⁧', '⁨', '⁩'];

  it('normalize_name strips every one of them, then trims', async () => {
    for (const ch of BIDI) {
      const r = await withClient(t.ownerUrl, (c) =>
        c.query<{ n: string }>('select normalize_name($1) as n', [` ${ch}Ac${ch}me${ch} `]),
      );
      expect(r.rows[0]?.n).toBe('Acme');
    }
  });

  it('registerAgency and renameAgency store the name without them', async () => {
    const owner = await makeUser(db, 'bidi');
    const id = await registerAgency(db, {
      userId: owner.userId,
      name: `Ac‮me⁦ Corp`,
      slug: unique('bidi').toLowerCase(),
    });
    expect(await agencyName(id)).toBe('Acme Corp');
    await renameAgency(db, { userId: owner.userId, agencyId: id }, `New‭ Name⁩`);
    expect(await agencyName(id)).toBe('New Name');
  });

  it('the table CHECK refuses to store one, even for the owner role', async () => {
    const err = await pgError(
      withClient(t.ownerUrl, (c) =>
        c.query('insert into agencies (name, slug) values ($1, $2)', [
          'Ac‮me',
          unique('bidichk').toLowerCase(),
        ]),
      ),
    );
    expect(err).toMatchObject({ code: '23514' });
  });
});
