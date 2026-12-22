import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  DomainError,
  US_REGIONS,
  createContact,
  createDatabase,
  deleteContact,
  getContact,
  listContacts,
  searchContacts,
  updateContact,
  type Database,
} from '../src';
import {
  cleanupTestResources,
  createTenancyTestDatabase,
  findRlsProblems,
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
  tryQuery,
  withClient,
  type Team,
} from './helpers';

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;
let A: Team;
let B: Team;
let aContact: string;
let bContact: string;

// 555-01xx is the reserved fictional range.
const PHONE_A = '+12125550101';
const PHONE_B = '+12125550102';

beforeAll(async () => {
  t = await createTenancyTestDatabase();
  dbs.push(t);
  db = await createDatabase(
    { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
    { max: 6 },
  );
  A = await makeTeam(db, t.ownerUrl, 'contacts-a');
  B = await makeTeam(db, t.ownerUrl, 'contacts-b');
  aContact = (
    await createContact(db, asActor(A.owner.userId, A.agencyId), {
      phone: PHONE_A,
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ADA@Example.com',
      company: 'Analytical Engines',
      region: 'ny',
    })
  ).id;
  bContact = (
    await createContact(db, asActor(B.owner.userId, B.agencyId), {
      phone: PHONE_B,
      firstName: 'Bob',
    })
  ).id;
});

afterAll(async () => {
  await db.close();
  await cleanupTestResources(dbs, []);
});

const owner = (team: Team) => asActor(team.owner.userId, team.agencyId);
const admin = (team: Team) => asActor(team.admin.userId, team.agencyId);
const agent = (team: Team) => asActor(team.agent.userId, team.agencyId);

/** The whole error a statement raised, so two failures can be compared field by field. */
async function failure(
  c: pg.Client,
  text: string,
  values: unknown[] = [],
): Promise<Record<string, unknown>> {
  await c.query('savepoint f');
  try {
    await c.query(text, values);
  } catch (e) {
    await c.query('rollback to savepoint f');
    const err = e as pg.DatabaseError;
    return {
      code: err.code,
      message: err.message,
      detail: err.detail,
      hint: err.hint,
      constraint: err.constraint,
      table: err.table,
      column: err.column,
      schema: err.schema,
    };
  }
  await c.query('release savepoint f');
  throw new Error('expected the statement to fail');
}

describe('M2a: contacts are isolated between agencies (C1)', () => {
  const NEW = { phone: '+12125550150' };

  /** Every way of presenting a tenant context that is not "an active member of A". */
  const contexts: { name: string; run: <T>(fn: (c: pg.Client) => Promise<T>) => Promise<T> }[] = [
    { name: 'no context at all', run: (fn) => inTx(t.appUrl, null, fn) },
    {
      name: 'agency A with agency B owner',
      run: (fn) => inTxAs(t.appUrl, A.agencyId, B.owner.userId, fn),
    },
    {
      name: 'agency A with a user id that does not exist',
      run: (fn) => inTxAs(t.appUrl, A.agencyId, '00000000-0000-4000-8000-000000000000', fn),
    },
    {
      name: 'a user of agency A but no agency',
      run: (fn) => inTx(t.appUrl, null, fn, A.owner.userId),
    },
    { name: 'agency A with no user', run: (fn) => inTx(t.appUrl, A.agencyId, fn) },
    {
      name: 'agency A, empty user, no system marker',
      run: (fn) => inTx(t.appUrl, A.agencyId, fn, ''),
    },
  ];

  it('an owner sees only their own agency, whatever the filter', async () => {
    await inTxAs(t.appUrl, A.agencyId, A.owner.userId, async (c) => {
      const all = await c.query<{ agency_id: string }>('select agency_id from contacts');
      expect(new Set(all.rows.map((r) => r.agency_id))).toEqual(new Set([A.agencyId]));
      expect(
        (await c.query('select 1 from contacts where agency_id = $1', [B.agencyId])).rowCount,
      ).toBe(0);
      expect((await c.query('select 1 from contacts where id = $1', [bContact])).rowCount).toBe(0);
      expect(
        (await c.query('select 1 from contacts where phone_e164 = $1', [PHONE_B])).rowCount,
      ).toBe(0);
    });
  });

  it('agency B sees only its own contacts', async () => {
    await inTxAs(t.appUrl, B.agencyId, B.owner.userId, async (c) => {
      const all = await c.query<{ agency_id: string }>('select agency_id from contacts');
      expect(all.rowCount).toBeGreaterThan(0);
      expect(new Set(all.rows.map((r) => r.agency_id))).toEqual(new Set([B.agencyId]));
      expect((await c.query('select 1 from contacts where id = $1', [aContact])).rowCount).toBe(0);
    });
  });

  it.each(contexts)('sees nothing and writes nothing with $name', async ({ run }) => {
    await run(async (c) => {
      expect((await c.query('select 1 from contacts')).rowCount).toBe(0);
      expect(
        (await c.query('select 1 from contacts where agency_id = $1', [A.agencyId])).rowCount,
      ).toBe(0);
      expect((await c.query('select 1 from contacts where id = $1', [aContact])).rowCount).toBe(0);
      for (const sql of [
        `insert into contacts (agency_id, phone_e164, source) values ('${A.agencyId}', '${NEW.phone}', 'manual')`,
        `update contacts set first_name = 'x' where id = '${aContact}'`,
        `delete from contacts where id = '${aContact}'`,
      ]) {
        const r = await tryQuery(c, sql);
        expect(r.ok, sql).toBe(false);
      }
      for (const [sql, values] of [
        ["select app_contact_create($1, null, null, null, null, null, 'manual')", [NEW.phone]],
        ['select app_contact_update($1, \'{"first_name":"x"}\'::jsonb)', [aContact]],
        ['select app_contact_delete($1)', [aContact]],
      ] as const) {
        const r = await tryQuery(c, sql, [...values]);
        expect(r.ok, sql).toBe(false);
      }
    });
    const after = await inTxAs(t.appUrl, A.agencyId, A.owner.userId, (c) =>
      c.query('select first_name from contacts where id = $1', [aContact]),
    );
    expect(after.rows).toEqual([{ first_name: 'Ada' }]);
  });

  it('a removed member and a member of another agency see nothing and write nothing', async () => {
    const removed = await makeUser(db, 'removed');
    await addMember(t.ownerUrl, A.agencyId, removed.userId, 'admin', 'removed');
    for (const user of [removed.userId, B.admin.userId, B.agent.userId]) {
      await inTxAs(t.appUrl, A.agencyId, user, async (c) => {
        expect((await c.query('select 1 from contacts')).rowCount).toBe(0);
        for (const [sql, values] of [
          ["select app_contact_create($1, null, null, null, null, null, 'manual')", [NEW.phone]],
          ['select app_contact_update($1, \'{"first_name":"x"}\'::jsonb)', [aContact]],
          ['select app_contact_delete($1)', [aContact]],
        ] as const) {
          expect(await tryQuery(c, sql, [...values]), sql).toMatchObject({
            ok: false,
            message: 'forbidden',
          });
        }
      });
    }
  });

  it("the system actor can read its agency's contacts and nothing else", async () => {
    await inTx(t.appUrl, A.agencyId, async (c) => {
      await c.query("select set_config('app.actor_kind', 'system', true)");
      const all = await c.query<{ agency_id: string }>('select agency_id from contacts');
      expect(all.rowCount).toBeGreaterThan(0);
      expect(new Set(all.rows.map((r) => r.agency_id))).toEqual(new Set([A.agencyId]));
      for (const [sql, values] of [
        ["select app_contact_create($1, null, null, null, null, null, 'manual')", [NEW.phone]],
        ['select app_contact_delete($1)', [aContact]],
      ] as const) {
        expect(await tryQuery(c, sql, [...values]), sql).toMatchObject({
          ok: false,
          message: 'forbidden',
        });
      }
    });
  });

  it('write privileges granted by mistake still do not let agency A touch agency B (the policies, not the GRANTs, decide)', async () => {
    const scratch = await createTenancyTestDatabase();
    dbs.push(scratch);
    const d = await createDatabase(
      { DATABASE_URL: scratch.appUrl, DATABASE_URL_SYSTEM: scratch.systemUrl },
      { max: 2 },
    );
    try {
      const a = await makeTeam(d, scratch.ownerUrl, 'rls-a');
      const b = await makeTeam(d, scratch.ownerUrl, 'rls-b');
      const bId = (await createContact(d, owner(b), { phone: PHONE_B })).id;
      await withClient(scratch.ownerUrl, (c) =>
        c.query('grant insert, update, delete on contacts to tt_app'),
      );
      await inTxAs(scratch.appUrl, a.agencyId, a.owner.userId, async (c) => {
        expect(
          await tryQuery(
            c,
            "insert into contacts (agency_id, phone_e164, source) values ($1, '+12125550177', 'manual')",
            [b.agencyId],
          ),
        ).toMatchObject({ ok: false, code: '42501' });
        const upd = await c.query('update contacts set first_name = $1 where id = $2', ['x', bId]);
        expect(upd.rowCount).toBe(0);
        const del = await c.query('delete from contacts where id = $1', [bId]);
        expect(del.rowCount).toBe(0);
      });
      // Not even the system actor, with the grants, can write.
      await inTx(scratch.appUrl, a.agencyId, async (c) => {
        await c.query("select set_config('app.actor_kind', 'system', true)");
        const del = await c.query('delete from contacts');
        expect(del.rowCount).toBe(0);
        expect(
          await tryQuery(
            c,
            "insert into contacts (agency_id, phone_e164, source) values ($1, '+12125550178', 'manual')",
            [a.agencyId],
          ),
        ).toMatchObject({ ok: false });
      });
      await withClient(scratch.ownerUrl, (c) =>
        c.query('revoke insert, update, delete on contacts from tt_app'),
      );
      const intact = await inTxAs(scratch.appUrl, b.agencyId, b.owner.userId, (c) =>
        c.query('select first_name, deleted_at from contacts where id = $1', [bId]),
      );
      expect(intact.rows).toEqual([{ first_name: null, deleted_at: null }]);
    } finally {
      await d.close();
    }
  });

  it('tt_app holds only column-level SELECT on contacts, and tt_system nothing', async () => {
    const r = await withClient(t.ownerUrl, (c) =>
      c.query<{ app_write: boolean; app_select_table: boolean; system_any: boolean }>(
        `select has_table_privilege('tt_app', 'contacts', 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') as app_write,
                has_table_privilege('tt_app', 'contacts', 'SELECT') as app_select_table,
                (has_table_privilege('tt_system', 'contacts', 'SELECT, INSERT, UPDATE, DELETE')
                 or has_any_column_privilege('tt_system', 'contacts', 'SELECT, INSERT, UPDATE')) as system_any`,
      ),
    );
    expect(r.rows[0]).toEqual({ app_write: false, app_select_table: false, system_any: false });
    const cols = await withClient(
      t.appUrl,
      async (c) =>
        (
          await c.query<{ column_name: string }>(
            `select a.attname as column_name from pg_attribute a
            where a.attrelid = 'contacts'::regclass and a.attnum > 0 and not a.attisdropped
              and has_column_privilege('tt_app', 'contacts', a.attname, 'INSERT, UPDATE')`,
          )
        ).rows,
    );
    expect(cols).toEqual([]);
  });
});

describe('M2a: only owners and admins may write contacts (C2)', () => {
  it('an agent can read and search but not create, update or delete: refused by the service and by the SQL functions', async () => {
    const a = agent(A);
    expect((await listContacts(db, a)).items.length).toBeGreaterThan(0);
    expect((await getContact(db, a, aContact)).phone).toBe(PHONE_A);
    expect((await searchContacts(db, a, { q: 'lovelace' })).items.map((c) => c.id)).toEqual([
      aContact,
    ]);
    expect(await code(createContact(db, a, { phone: '+12125550160' }))).toBe('forbidden');
    expect(await code(updateContact(db, a, aContact, { firstName: 'Mallory' }))).toBe('forbidden');
    expect(await code(deleteContact(db, a, aContact))).toBe('forbidden');
    // Past the TypeScript check, by hand: the database says no on its own.
    await inTxAs(t.appUrl, A.agencyId, A.agent.userId, async (c) => {
      for (const [sql, values] of [
        ["select app_contact_create($1, null, null, null, null, null, 'manual')", ['+12125550160']],
        ['select app_contact_update($1, \'{"first_name":"Mallory"}\'::jsonb)', [aContact]],
        ['select app_contact_delete($1)', [aContact]],
      ] as const) {
        expect(await tryQuery(c, sql, [...values]), sql).toMatchObject({
          ok: false,
          code: 'TT001',
          message: 'forbidden',
        });
      }
      for (const sql of [
        "insert into contacts (agency_id, phone_e164, source) values (current_setting('app.agency_id')::uuid, '+12125550161', 'manual')",
        "update contacts set first_name = 'Mallory'",
        'delete from contacts',
      ]) {
        expect(await tryQuery(c, sql), sql).toMatchObject({ ok: false, code: '42501' });
      }
    });
    expect((await getContact(db, owner(A), aContact)).firstName).toBe('Ada');
  });

  it('an owner and an admin can create, update and delete', async () => {
    for (const [who, phone] of [
      [owner(A), '+12125550170'],
      [admin(A), '+12125550171'],
    ] as const) {
      const created = await createContact(db, who, { phone, firstName: 'Temp' });
      const updated = await updateContact(db, who, created.id, { lastName: 'Person' });
      expect(updated.lastName).toBe('Person');
      await deleteContact(db, who, created.id);
      expect(await code(getContact(db, who, created.id))).toBe('not_found');
    }
  });

  it('a member demoted to agent loses write access at once', async () => {
    const x = await makeUser(db, 'demoted');
    await addMember(t.ownerUrl, A.agencyId, x.userId, 'admin');
    const who = asActor(x.userId, A.agencyId);
    const c1 = await createContact(db, who, { phone: '+12125550172' });
    await withClient(t.ownerUrl, (c) =>
      c.query("update memberships set role = 'agent' where agency_id = $1 and user_id = $2", [
        A.agencyId,
        x.userId,
      ]),
    );
    expect(await code(createContact(db, who, { phone: '+12125550173' }))).toBe('forbidden');
    expect(await code(deleteContact(db, who, c1.id))).toBe('forbidden');
  });

  it("another agency's contact is not_found, never forbidden or visible, for every operation", async () => {
    const who = owner(A);
    expect(await code(getContact(db, who, bContact))).toBe('not_found');
    expect(await code(updateContact(db, who, bContact, { firstName: 'x' }))).toBe('not_found');
    expect(await code(deleteContact(db, who, bContact))).toBe('not_found');
    expect((await getContact(db, owner(B), bContact)).firstName).toBe('Bob');
    expect((await searchContacts(db, who, { q: PHONE_B })).items).toEqual([]);
    expect((await searchContacts(db, who, { q: 'bob' })).items).toEqual([]);
  });
});

describe('M2a: phone numbers are unique per agency (C5)', () => {
  it('a duplicate in the same agency is contact_exists; the same number in another agency is allowed', async () => {
    const phone = '+12125550180';
    await createContact(db, owner(A), { phone });
    expect(await code(createContact(db, admin(A), { phone }))).toBe('contact_exists');
    const other = await createContact(db, owner(B), { phone });
    expect(other.phone).toBe(phone);
    expect(await code(createContact(db, owner(B), { phone: '(212) 555-0180' }))).toBe(
      'contact_exists',
    );
  });

  it('the error is identical whether or not another agency has the number, and carries no key or value', async () => {
    const taken = '+12125550181'; // in A and in B
    const takenOnlyHere = '+12125550182'; // in A only
    await createContact(db, owner(A), { phone: taken });
    await createContact(db, owner(B), { phone: taken });
    await createContact(db, owner(A), { phone: takenOnlyHere });
    const errors: Record<string, unknown>[] = [];
    for (const phone of [taken, takenOnlyHere]) {
      await inTxAs(t.appUrl, A.agencyId, A.owner.userId, async (c) => {
        errors.push(
          await failure(
            c,
            "select app_contact_create($1, null, null, null, null, null, 'manual')",
            [phone],
          ),
        );
      });
    }
    expect(errors[0]).toEqual(errors[1]);
    expect(errors[0]).toMatchObject({ code: 'TT001', message: 'contact_exists' });
    const text = JSON.stringify(errors);
    expect(text).not.toContain('2125550');
    expect(text).not.toContain(B.agencyId);
    expect(text).not.toContain(A.agencyId);
  });

  it('changing a number to one already used in the agency is contact_exists, to one used elsewhere is fine', async () => {
    const first = await createContact(db, owner(A), { phone: '+12125550183' });
    const second = await createContact(db, owner(A), { phone: '+12125550184' });
    await createContact(db, owner(B), { phone: '+12125550185' });
    expect(await code(updateContact(db, owner(A), second.id, { phone: first.phone }))).toBe(
      'contact_exists',
    );
    const moved = await updateContact(db, owner(A), second.id, { phone: '212-555-0185' });
    expect(moved.phone).toBe('+12125550185');
    // Keeping its own number is not a conflict.
    expect((await updateContact(db, owner(A), moved.id, { phone: '+12125550185' })).phone).toBe(
      '+12125550185',
    );
  });

  it('a soft-deleted number can be created again, and the deleted row no longer shows up anywhere', async () => {
    const phone = '+12125550186';
    const first = await createContact(db, owner(A), { phone, firstName: 'Old' });
    await deleteContact(db, owner(A), first.id);
    expect(await code(deleteContact(db, owner(A), first.id))).toBe('not_found');
    expect(await code(updateContact(db, owner(A), first.id, { firstName: 'x' }))).toBe('not_found');
    expect((await searchContacts(db, owner(A), { q: phone })).items).toEqual([]);
    const again = await createContact(db, owner(A), { phone, firstName: 'New' });
    expect(again.id).not.toBe(first.id);
    expect(
      (await searchContacts(db, owner(A), { q: phone })).items.map((c) => c.firstName),
    ).toEqual(['New']);
    const row = await withClient(t.ownerUrl, (c) =>
      c.query(
        'select count(*)::int as n, count(deleted_at)::int as gone from contacts where agency_id = $1 and phone_e164 = $2',
        [A.agencyId, phone],
      ),
    );
    expect(row.rows[0]).toEqual({ n: 2, gone: 1 });
  });
});

describe('K1: app_contact_create takes the source from its caller, restricted to an allowlist', () => {
  const AS_OWNER = <T>(fn: (c: pg.Client) => Promise<T>): Promise<T> =>
    inTxAs(t.appUrl, A.agencyId, A.owner.userId, fn);

  it('stores each allowed source and refuses any other with invalid_input', async () => {
    await AS_OWNER(async (c) => {
      let n = 0;
      for (const source of ['manual', 'import', 'research_promotion', 'inbound']) {
        n += 1;
        const { rows } = await c.query<{ id: string }>(
          'select app_contact_create($1, null, null, null, null, null, $2) as id',
          [`+164655501${n}0`, source],
        );
        const got = await c.query<{ source: string }>('select source from contacts where id = $1', [
          rows[0]?.id,
        ]);
        expect(got.rows[0]?.source, source).toBe(source);
      }
      for (const bad of ['', 'Manual', 'fax', 'manual ', "x'; --"]) {
        expect(
          await failure(c, 'select app_contact_create($1, null, null, null, null, null, $2)', [
            '+16465550189',
            bad,
          ]),
          JSON.stringify(bad),
        ).toMatchObject({ code: 'TT001', message: 'invalid_input' });
      }
      expect(
        await failure(c, 'select app_contact_create($1, null, null, null, null, null, null)', [
          '+16465550189',
        ]),
      ).toMatchObject({ code: 'TT001', message: 'invalid_input' });
    });
  });

  it('the HTTP-facing service always writes manual', async () => {
    const made = await createContact(db, owner(A), { phone: '+16465550195' });
    expect(made.source).toBe('manual');
  });
});

describe('M2a: the database validates and normalises on its own (C4)', () => {
  const create = (c: pg.Client, ...args: (string | null)[]) =>
    failure(c, "select app_contact_create($1, $2, $3, $4, $5, $6, 'manual')", args);
  const AS_OWNER = <T>(fn: (c: pg.Client) => Promise<T>): Promise<T> =>
    inTxAs(t.appUrl, A.agencyId, A.owner.userId, fn);

  it.each([
    '4155550123',
    '+4155550123',
    '+14155550123 ',
    '+11155550123',
    '+10155550123',
    '+14151550123',
    '+14150550123',
    '+1415555012',
    '+141555501234',
    '+1415555012a',
    '(415) 555-0123',
    '',
  ])('refuses the phone %j with invalid_phone', async (phone) => {
    await AS_OWNER(async (c) => {
      expect(await create(c, phone, null, null, null, null, null)).toMatchObject({
        code: 'TT001',
        message: 'invalid_phone',
      });
    });
  });

  it('refuses a missing phone, and the table CHECK rejects a bad number written around the functions', async () => {
    await AS_OWNER(async (c) => {
      expect(await create(c, null, null, null, null, null, null)).toMatchObject({
        message: 'invalid_phone',
      });
    });
    await withClient(t.ownerUrl, async (c) => {
      for (const bad of ['4155550123', '+14155550123x', '+11155550123', '+442079460958', '']) {
        await expect(
          c.query(
            "insert into contacts (agency_id, phone_e164, source) values ($1, $2, 'manual')",
            [A.agencyId, bad],
          ),
          bad,
        ).rejects.toMatchObject({ code: '23514', constraint: 'contacts_phone_e164_check' });
      }
      await expect(
        c.query(
          "insert into contacts (agency_id, phone_e164, source) values ($1, '+12125550190', 'fax')",
          [A.agencyId],
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'contacts_source_check' });
      await expect(
        c.query(
          "insert into contacts (agency_id, phone_e164, source, region) values ($1, '+12125550190', 'manual', 'ZZ')",
          [A.agencyId],
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'contacts_region_check' });
      await expect(
        c.query(
          "insert into contacts (agency_id, phone_e164, source, email) values ($1, '+12125550190', 'manual', 'Not An Email')",
          [A.agencyId],
        ),
      ).rejects.toMatchObject({ message: 'invalid_email' });
    });
  });

  it('stores trimmed text, a lower-cased address and an upper-cased region, and turns blanks into null', async () => {
    const c1 = await createContact(db, owner(A), {
      phone: '+12125550191',
      firstName: '  Grace ',
      lastName: 'Ho‮pper',
      email: '  Grace.Hopper@Navy.Example ',
      company: '   ',
      region: ' ca ',
    });
    expect(c1).toMatchObject({
      firstName: 'Grace',
      lastName: 'Hopper',
      email: 'grace.hopper@navy.example',
      company: null,
      region: 'CA',
      source: 'manual',
      createdBy: A.owner.userId,
    });
    const cleared = await updateContact(db, owner(A), c1.id, {
      email: '',
      region: null,
      firstName: ' ',
    });
    expect(cleared).toMatchObject({
      email: null,
      region: null,
      firstName: null,
      lastName: 'Hopper',
    });
  });

  it('refuses a bad region, a bad or non-ASCII email, over-long text and unknown change keys', async () => {
    await AS_OWNER(async (c) => {
      expect(await create(c, '+12125550192', null, null, null, null, 'ZZ')).toMatchObject({
        message: 'invalid_region',
      });
      expect(await create(c, '+12125550192', null, null, 'nope', null, null)).toMatchObject({
        message: 'invalid_email',
      });
      expect(
        await create(c, '+12125550192', null, null, 'josé@example.com', null, null),
      ).toMatchObject({
        message: 'email_not_ascii',
      });
      expect(
        await create(c, '+12125550192', 'x'.repeat(101), null, null, null, null),
      ).toMatchObject({
        message: 'invalid_input',
      });
      expect(
        await create(c, '+12125550192', null, null, null, 'x'.repeat(201), null),
      ).toMatchObject({
        message: 'invalid_input',
      });
      for (const changes of [
        '{}',
        '[]',
        '"x"',
        '{"agency_id":"00000000-0000-4000-8000-000000000000"}',
        '{"source":"import"}',
        '{"deleted_at":null}',
        '{"first_name":5}',
        '{"phone":null}',
        '{"first_name":{"a":1}}',
      ]) {
        expect(
          await failure(c, 'select app_contact_update($1, $2::jsonb)', [aContact, changes]),
          changes,
        ).toMatchObject({ message: 'invalid_input' });
      }
    });
  });

  it('knows exactly the regions the application lists', async () => {
    const all: string[] = [];
    for (const x of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
      for (const y of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') all.push(`${x}${y}`);
    }
    const accepted = await withClient(t.ownerUrl, async (c) =>
      (
        await c.query<{ r: string }>(
          'select r from unnest($1::text[]) r where is_us_region(r) order by 1',
          [all],
        )
      ).rows.map((row) => row.r),
    );
    expect(accepted).toEqual([...US_REGIONS].sort());
  });
});

describe('M2a: audit and shape', () => {
  it('writes an audit row per change with ids and field names only, and reserves the contact. prefix', async () => {
    const created = await createContact(db, owner(A), {
      phone: '+12125550195',
      email: 'audit@example.com',
    });
    await updateContact(db, admin(A), created.id, { company: 'Audit Co', phone: '+12125550196' });
    await deleteContact(db, owner(A), created.id);
    const rows = await withClient(t.ownerUrl, (c) =>
      c.query<{ action: string; actor_user_id: string; detail: unknown }>(
        "select action, actor_user_id, detail from audit_log where agency_id = $1 and detail->>'contact_id' = $2 order by id",
        [A.agencyId, created.id],
      ),
    );
    expect(rows.rows).toEqual([
      {
        action: 'contact.created',
        actor_user_id: A.owner.userId,
        detail: { contact_id: created.id, source: 'manual' },
      },
      {
        action: 'contact.updated',
        actor_user_id: A.admin.userId,
        detail: { contact_id: created.id, fields: ['phone', 'company'] },
      },
      {
        action: 'contact.deleted',
        actor_user_id: A.owner.userId,
        detail: { contact_id: created.id },
      },
    ]);
    const text = JSON.stringify(rows.rows);
    expect(text).not.toContain('2125550');
    expect(text).not.toContain('audit@example.com');
    await inTxAs(t.appUrl, A.agencyId, A.admin.userId, async (c) => {
      for (const action of ['contact.created', 'contact.deleted', 'contact.anything']) {
        expect(await tryQuery(c, 'select app_audit_append($1)', [action]), action).toMatchObject({
          ok: false,
          message: 'reserved_audit_action',
        });
      }
    });
  });

  it('has no consent, opt-in or messaging column: a contact is not messageable', async () => {
    const cols = await withClient(t.ownerUrl, async (c) =>
      (
        await c.query<{ column_name: string }>(
          "select column_name from information_schema.columns where table_name = 'contacts' order by ordinal_position",
        )
      ).rows.map((r) => r.column_name),
    );
    expect(cols).toEqual([
      'id',
      'agency_id',
      'phone_e164',
      'first_name',
      'last_name',
      'email',
      'company',
      'region',
      'source',
      'created_by',
      'created_at',
      'updated_at',
      'deleted_at',
    ]);
    expect(
      cols.filter((n) => /consent|opt|messag|subscri|status|eligib|dnc|suppress/i.test(n)),
    ).toEqual([]);
  });

  it('keeps the keyset and search indexes the queries rely on', async () => {
    const idx = await withClient(
      t.ownerUrl,
      async (c) =>
        (
          await c.query<{ indexname: string; indexdef: string }>(
            "select indexname, indexdef from pg_indexes where tablename = 'contacts' order by indexname",
          )
        ).rows,
    );
    const defs = Object.fromEntries(idx.map((i) => [i.indexname, i.indexdef.replace(/\s+/g, ' ')]));
    expect(Object.keys(defs).sort()).toEqual([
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
    ]);
    expect(defs.contacts_agency_phone_key).toMatch(
      /UNIQUE INDEX .*\(agency_id, phone_e164 text_pattern_ops\) WHERE \(deleted_at IS NULL\)/,
    );
    expect(defs.contacts_search_email_idx).toMatch(
      /\(agency_id, \(*contact_search_prefix\(email\) COLLATE "C"\)*, id\) WHERE \(\(deleted_at IS NULL\) AND \(email IS NOT NULL\)\)/,
    );
    expect(defs.contacts_agency_created_idx).toMatch(/\(agency_id, created_at DESC, id DESC\)/);
    expect(defs.contacts_search_grams_idx).toMatch(/USING gin \(.*contact_search_grams\(/);
  });
});

describe('M2a: the catalog check recognises the contacts policies exactly (C1)', () => {
  it('finds no problem in the migrated schema, where contacts is protected like every tenant table', async () => {
    const found = await withClient(t.appUrl, (c) => findRlsProblems(c));
    expect(found).toEqual([]);
    const rls = await withClient(t.ownerUrl, (c) =>
      c.query<{ polname: string; polcmd: string }>(
        "select polname, polcmd::text from pg_policy where polrelid = 'contacts'::regclass order by polname",
      ),
    );
    expect(rls.rows).toEqual([
      { polname: 'owner_access', polcmd: '*' },
      { polname: 'tenant_isolation', polcmd: '*' },
      { polname: 'tenant_system_read', polcmd: 'r' },
    ]);
  });

  describe('and still detects a deliberately weak policy on a contacts-like table', () => {
    let scratch: TenancyTestDatabase;
    const KEYED = `agency_id = nullif(current_setting('app.agency_id', true), '')::uuid`;
    const ACTOR = '(select internal_actor_access())';
    const MEMBER = `${KEYED} and ${ACTOR} = 'member'`;
    const SYSTEM = `${KEYED} and ${ACTOR} = 'system'`;

    beforeAll(async () => {
      scratch = await createTenancyTestDatabase();
      dbs.push(scratch);
    });

    const problemsOf = async (setup: string[]): Promise<Record<string, string>> => {
      const found = await withClient(scratch.ownerUrl, async (c) => {
        await c.query('begin');
        try {
          for (const stmt of setup) await c.query(stmt);
          return await findRlsProblems(c);
        } finally {
          await c.query('rollback');
        }
      });
      return Object.fromEntries(found.map((f) => [f.object, f.problems.join(' | ')]));
    };

    const like = (name: string): string[] => [
      `create table ${name} (id uuid primary key, agency_id uuid not null, phone_e164 text not null)`,
      `grant select (id, agency_id, phone_e164) on ${name} to tt_app`,
      `alter table ${name} enable row level security`,
      `alter table ${name} force row level security`,
    ];

    it('flags a policy that ignores the actor, one that is always true, a system policy that can write, and a missing FORCE', async () => {
      const found = await problemsOf([
        ...like('contacts_noactor'),
        `create policy p on contacts_noactor for all to tt_app using (${KEYED}) with check (${KEYED})`,
        `create policy r on contacts_noactor for select to tt_app using (${SYSTEM})`,
        ...like('contacts_open'),
        'create policy p on contacts_open for all to tt_app using (true) with check (true)',
        `create policy r on contacts_open for select to tt_app using (${SYSTEM})`,
        ...like('contacts_orfalse'),
        `create policy p on contacts_orfalse for all to tt_app using (${MEMBER} or ${SYSTEM}) with check (${MEMBER})`,
        `create policy r on contacts_orfalse for select to tt_app using (${SYSTEM})`,
        ...like('contacts_unforced'),
        'alter table contacts_unforced no force row level security',
        `create policy p on contacts_unforced for all to tt_app using (${MEMBER}) with check (${MEMBER})`,
        `create policy r on contacts_unforced for select to tt_app using (${SYSTEM})`,
        ...like('contacts_fine'),
        `create policy p on contacts_fine for all to tt_app using (${MEMBER}) with check (${MEMBER})`,
        `create policy r on contacts_fine for select to tt_app using (${SYSTEM})`,
      ]);
      expect(Object.keys(found).sort()).toEqual([
        'table contacts_noactor',
        'table contacts_open',
        'table contacts_orfalse',
        'table contacts_unforced',
      ]);
      expect(found['table contacts_noactor']).toMatch(/USING is not the expected tenant predicate/);
      expect(found['table contacts_open']).toMatch(
        /USING is not the expected tenant predicate: true/,
      );
      expect(found['table contacts_orfalse']).toMatch(/USING is not the expected tenant predicate/);
      expect(found['table contacts_unforced']).toMatch(/not forced/);
    });
  });
});

describe('M2a: services reject what the database would', () => {
  it('turns every common US format into the same stored E.164 number, and refuses the rest with a reason', async () => {
    const formats = ['(212) 555-0140', '212-555-0141', '1 212 555 0142', '+1 212.555.0143'];
    const stored = [];
    for (const phone of formats) stored.push((await createContact(db, owner(A), { phone })).phone);
    expect(stored).toEqual(['+12125550140', '+12125550141', '+12125550142', '+12125550143']);
    for (const [phone, reason] of [
      ['212-555-0140 x9', 'extension'],
      ['+44 20 7946 0958', 'not_nanp'],
      ['911-555-0123', 'service_area_code'],
      ['212-911-0123', 'service_exchange'],
      ['012-555-0123', 'invalid_area_code'],
      ['212-155-0123', 'invalid_exchange'],
      ['555-212-0123', 'fictional_area_code'],
      ['900-212-0123', 'premium_rate'],
      ['212-976-0123', 'premium_rate'],
      ['800-212-0123', 'toll_free'],
      ['521-212-0123', 'non_geographic'],
      ['12345', 'wrong_length'],
    ] as const) {
      const error = await createContact(db, owner(A), { phone }).catch((e: unknown) => e);
      expect(error, phone).toBeInstanceOf(DomainError);
      expect(error).toMatchObject({ code: 'invalid_phone', reason });
    }
  });

  it('refuses malformed ids and arguments with invalid_input', async () => {
    expect(await code(getContact(db, owner(A), 'not-a-uuid'))).toBe('invalid_input');
    expect(await code(deleteContact(db, owner(A), '1'))).toBe('invalid_input');
    expect(await code(updateContact(db, owner(A), aContact, {}))).toBe('invalid_input');
    expect(
      await code(createContact(db, owner(A), { phone: '+12125550199', firstName: 'a\u0000b' })),
    ).toBe('invalid_input');
    expect(await code(listContacts(db, owner(A), { limit: 0 }))).toBe('invalid_input');
    expect(await code(listContacts(db, owner(A), { limit: 101 }))).toBe('invalid_input');
    expect(await code(listContacts(db, owner(A), { cursor: 'garbage' }))).toBe('invalid_input');
    expect(await code(searchContacts(db, owner(A), { q: 'a' }))).toBe('query_too_short');
    expect(await code(searchContacts(db, owner(A), { q: 'x'.repeat(201) }))).toBe('invalid_input');
  });
});
