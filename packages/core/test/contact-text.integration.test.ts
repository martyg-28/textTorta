import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DomainError,
  createContact,
  hasNoHiddenCharacters,
  updateContact,
  type Database,
} from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import {
  asActor,
  inTxAs,
  newTenancyDb,
  tryQuery,
  withClient,
  type Team,
  makeTeam,
} from './helpers';

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;
let team: Team;

beforeAll(async () => {
  ({ t, db } = await newTenancyDb(dbs));
  team = await makeTeam(db, t.ownerUrl, 'hygiene');
});

afterAll(async () => {
  await db.close();
  await cleanupTestResources(dbs, []);
});

let madeCount = 0;
const owner = () => asActor(team.owner.userId, team.agencyId);

describe('K4: text hygiene', () => {
  it('K4: the SQL and TypeScript hidden-character checks agree on every code point', async () => {
    const rows = await withClient(t.ownerUrl, (c) =>
      c.query<{ cp: number }>(
        `select cp from generate_series(1, 1114111) cp
          where not (cp between 55296 and 57343) and contact_text_has_hidden('a' || chr(cp) || 'b')`,
      ),
    );
    const fromSql = rows.rows.map((r) => r.cp);
    const fromTs: number[] = [];
    for (let cp = 1; cp <= 0x10ffff; cp += 1) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      if (!hasNoHiddenCharacters(`a${String.fromCodePoint(cp)}b`)) fromTs.push(cp);
    }
    expect(fromSql).toEqual(fromTs);
    // Spot checks, so agreement on an empty set could not pass.
    for (const cp of [
      0x9, 0xa, 0xd, 0x7f, 0x85, 0x200b, 0x2060, 0xfeff, 0xfdd0, 0xfffe, 0x10ffff,
    ]) {
      expect(fromSql).toContain(cp);
    }
    expect(fromSql).not.toContain(0x20);
    expect(fromSql).not.toContain(0xe9);
  });

  it.each([
    ['a tab', 'Ann\tLee'],
    ['a line feed', 'Ann\nLee'],
    ['a carriage return', 'Ann\rLee'],
    ['a C0 control', 'Ann\u0007'],
    ['a C1 control', 'Ann\u0085Lee'],
    ['a zero-width space', 'Ann​Lee'],
    ['a zero-width joiner', 'Ann‍Lee'],
    ['a word joiner', 'Ann⁠Lee'],
    ['a byte order mark', '﻿Ann'],
    ['a noncharacter', 'Ann￾Lee'],
    ['a plane-1 noncharacter', 'Ann\u{1fffe}'],
  ])('K4: the service refuses %s in every contact text field', async (_, value) => {
    for (const field of ['firstName', 'lastName', 'company', 'email', 'region'] as const) {
      const error = await createContact(db, owner(), {
        phone: '+14155550001',
        [field]: value,
      }).catch((e: unknown) => e);
      expect(error, field).toBeInstanceOf(DomainError);
      expect(error).toMatchObject({ code: 'invalid_input' });
    }
    madeCount += 1;
    const made = await createContact(db, owner(), { phone: `+1415555${String(2000 + madeCount)}` });
    const updated = await updateContact(db, owner(), made.id, { company: value }).catch(
      (e: unknown) => e,
    );
    expect(updated).toMatchObject({ code: 'invalid_input' });
  });

  it('K4: the database functions refuse them too, called by hand as the application role', async () => {
    const hidden = ['\t', '\n', '\r', '\u0007', '\u0085', '​', '‍', '⁠', '﻿', '￾'];
    await inTxAs(t.appUrl, team.agencyId, team.owner.userId, async (c) => {
      for (const ch of hidden) {
        for (const [i, column] of ['first_name', 'last_name', 'company'].entries()) {
          const position = [1, 2, 4][i] as number;
          const args = [`+1415555${3000 + i}`, null, null, null, null, null, 'manual'] as (
            string | null
          )[];
          args[position] = `Ann${ch}Lee`;
          expect(
            await tryQuery(c, 'select app_contact_create($1, $2, $3, $4, $5, $6, $7)', args),
            `${column} ${JSON.stringify(ch)}`,
          ).toMatchObject({ ok: false, message: 'invalid_input' });
        }
        expect(
          await tryQuery(c, "select app_contact_create($1, null, null, $2, null, null, 'manual')", [
            '+14155553100',
            `a${ch}b@example.test`,
          ]),
          `email ${JSON.stringify(ch)}`,
        ).toMatchObject({ ok: false });
        expect(
          await tryQuery(
            c,
            "select app_contact_create('+14155553101', $1, null, null, null, null, 'manual')",
            [`Ann${ch}`],
          ),
        ).toMatchObject({ ok: false, message: 'invalid_input' });
      }
      // Ordinary text, including accents and a space, is still accepted.
      expect(
        await tryQuery(
          c,
          "select app_contact_create('+14155553102', 'José', 'Álvarez', null, 'Café Co', null, 'manual')",
        ),
      ).toMatchObject({ ok: true });
    });
  });

  it('K4: the table CHECK refuses a hidden character written by someone who skips the functions', async () => {
    await withClient(t.ownerUrl, async (c) => {
      await c.query('begin');
      for (const [column, value] of [
        ['first_name', 'Ann​'],
        ['last_name', 'Ann\tLee'],
        ['company', 'Co\u0085'],
        ['email', 'a\u0001b@example.test'],
      ] as const) {
        const result = await tryQuery(
          c,
          `insert into contacts (agency_id, phone_e164, source, ${column}) values ($1, '+14155559999', 'manual', $2)`,
          [team.agencyId, value],
        );
        expect(result, column).toMatchObject({ ok: false });
      }
      await c.query('rollback');
    });
  });
});
