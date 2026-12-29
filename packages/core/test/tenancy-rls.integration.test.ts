import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, inviteMember, type Database } from '../src';
import {
  cleanupTestResources,
  createTenancyTestDatabase,
  findRlsProblems,
  listExposedRelations,
  type TenancyTestDatabase,
} from '../src/testing';
import { addMember, inTx, inTxAs, makeAgency, makeUser, tryQuery, withClient } from './helpers';

const TENANT_TABLES = ['agencies', 'memberships', 'invites', 'audit_log'] as const;
/** The agency column of each tenant table. */
const KEY: Record<(typeof TENANT_TABLES)[number], string> = {
  agencies: 'id',
  memberships: 'agency_id',
  invites: 'agency_id',
  audit_log: 'agency_id',
};

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;
let A: string;
let B: string;
let aOwner: { userId: string; email: string };
let bOwner: { userId: string; email: string };
let shared: { userId: string; email: string };

beforeAll(async () => {
  t = await createTenancyTestDatabase();
  dbs.push(t);
  db = await createDatabase(
    { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
    { max: 4 },
  );
  const a = await makeAgency(db, 'a');
  const b = await makeAgency(db, 'b');
  A = a.agencyId;
  B = b.agencyId;
  aOwner = a.owner;
  bOwner = b.owner;
  // Each agency gets an invite (so invites and audit_log have rows), and one person belongs to both.
  await inviteMember(
    db,
    { userId: aOwner.userId, agencyId: A },
    { email: 'x@example.com', role: 'agent' },
  );
  await inviteMember(
    db,
    { userId: bOwner.userId, agencyId: B },
    { email: 'y@example.com', role: 'agent' },
  );
  shared = await makeUser(db, 'shared');
  await addMember(t.ownerUrl, A, shared.userId, 'agent');
  await addMember(t.ownerUrl, B, shared.userId, 'agent');
});

afterAll(async () => {
  await db.close();
  await cleanupTestResources(dbs, []);
});

const ownerOf = (agency: string): string => (agency === A ? aOwner.userId : bOwner.userId);

/** Valid-looking INSERT statements targeting agency `target`, one per tenant table. */
function insertFor(table: (typeof TENANT_TABLES)[number], target: string, user: string) {
  switch (table) {
    case 'agencies':
      return {
        sql: 'insert into agencies (id, name, slug) values ($1, $2, $3)',
        values: [target, 'x', `slug-${target}`],
      };
    case 'memberships':
      return {
        sql: "insert into memberships (agency_id, user_id, role) values ($1, $2, 'agent')",
        values: [target, user],
      };
    case 'invites':
      return {
        sql: `insert into invites (agency_id, email, role, token_hash, expires_at, invited_by)
              values ($1, 'z@example.com', 'agent', decode(repeat('ab', 32), 'hex'), now() + interval '1 day', $2)`,
        values: [target, user],
      };
    case 'audit_log':
      return {
        sql: "insert into audit_log (agency_id, actor_user_id, action) values ($1, $2, 'x')",
        values: [target, user],
      };
  }
}

describe('T1: tt_app in agency A cannot touch agency B (hand-written SQL, no agency filter)', () => {
  it.each(TENANT_TABLES)('%s: unfiltered SELECT returns only agency A rows', async (table) => {
    await inTxAs(t.appUrl, A, aOwner.userId, async (c) => {
      const key = KEY[table];
      const all = await c.query<{ k: string }>(`select ${key} as k from ${table}`);
      expect(all.rows.length).toBeGreaterThan(0);
      expect(new Set(all.rows.map((r) => r.k))).toEqual(new Set([A]));
      const b = await c.query(`select ${key} from ${table} where ${key} = $1`, [B]);
      expect(b.rowCount).toBe(0);
    });
  });

  it.each(TENANT_TABLES)('%s: INSERT with agency B id is rejected', async (table) => {
    await inTxAs(t.appUrl, A, aOwner.userId, async (c) => {
      const { sql, values } = insertFor(table, B, aOwner.userId);
      const r = await tryQuery(c, sql, values);
      expect(r.ok).toBe(false);
    });
  });

  it.each(TENANT_TABLES)('%s: UPDATE of agency B rows affects nothing or errors', async (table) => {
    const col: Record<string, string> = {
      agencies: 'name',
      memberships: 'updated_at',
      invites: 'revoked_at',
      audit_log: 'action',
    };
    await inTxAs(t.appUrl, A, aOwner.userId, async (c) => {
      const value =
        table === 'audit_log' ? "'hacked'" : table === 'agencies' ? "'hacked'" : 'now()';
      const r = await tryQuery(
        c,
        `update ${table} set ${col[table]} = ${value} where ${KEY[table]} = $1`,
        [B],
      );
      if (r.ok) expect(r.rowCount).toBe(0);
    });
    // Verified as tt_app from inside each agency, not as the owner: B's rows are intact and nothing in A
    // or B was rewritten.
    const bRows = await inTxAs(t.appUrl, B, bOwner.userId, (c) =>
      c.query(`select 1 from ${table} where ${KEY[table]} = $1`, [B]),
    );
    expect(bRows.rowCount).toBeGreaterThan(0);
    for (const agency of [A, B]) {
      const hacked = await inTxAs(t.appUrl, agency, ownerOf(agency), (c) =>
        c.query(`select 1 from agencies where name = 'hacked'`),
      );
      expect(hacked.rowCount).toBe(0);
      const audit = await inTxAs(t.appUrl, agency, ownerOf(agency), (c) =>
        c.query(`select 1 from audit_log where action = 'hacked'`),
      );
      expect(audit.rowCount).toBe(0);
    }
  });

  it.each(TENANT_TABLES)('%s: DELETE of agency B rows affects nothing or errors', async (table) => {
    const count = (agency: string): Promise<number | undefined> =>
      inTxAs(
        t.appUrl,
        agency,
        ownerOf(agency),
        async (c) =>
          (await c.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0]?.n,
      );
    const before = { a: await count(A), b: await count(B) };
    await inTxAs(t.appUrl, A, aOwner.userId, async (c) => {
      const r = await tryQuery(c, `delete from ${table} where ${KEY[table]} = $1`, [B]);
      if (r.ok) expect(r.rowCount).toBe(0);
      const all = await tryQuery(c, `delete from ${table}`);
      expect(all.ok).toBe(false);
    });
    expect({ a: await count(A), b: await count(B) }).toEqual(before);
  });

  describe('with write privileges granted temporarily, RLS itself (not just GRANTs) blocks agency B', () => {
    let rlsDb: TenancyTestDatabase;
    let a: string;
    let b: string;
    let u: string;

    beforeAll(async () => {
      rlsDb = await createTenancyTestDatabase();
      dbs.push(rlsDb);
      const d = await createDatabase(
        { DATABASE_URL: rlsDb.appUrl, DATABASE_URL_SYSTEM: rlsDb.systemUrl },
        { max: 2 },
      );
      try {
        const ra = await makeAgency(d, 'ra');
        const rb = await makeAgency(d, 'rb');
        a = ra.agencyId;
        b = rb.agencyId;
        u = ra.owner.userId;
        await inviteMember(
          d,
          { userId: ra.owner.userId, agencyId: a },
          { email: 'p@example.com', role: 'agent' },
        );
        await inviteMember(
          d,
          { userId: rb.owner.userId, agencyId: b },
          { email: 'q@example.com', role: 'agent' },
        );
      } finally {
        await d.close();
      }
      await withClient(rlsDb.ownerUrl, async (c) => {
        // Exactly what a future careless migration might do: blanket write grants.
        await c.query(
          'grant insert, update, delete on agencies, memberships, invites, audit_log to tt_app',
        );
      });
    });

    it.each(TENANT_TABLES)(
      '%s: INSERT for B fails with a row-level security violation',
      async (table) => {
        await inTxAs(rlsDb.appUrl, a, u, async (c) => {
          const { sql, values } = insertFor(table, b, u);
          const r = await tryQuery(c, sql, values);
          expect(r).toMatchObject({ ok: false });
          if (!r.ok) expect(r.message).toMatch(/row-level security/);
        });
      },
    );

    it.each(TENANT_TABLES)(
      '%s: with write privileges and no tenant context, INSERT fails on row-level security',
      async (table) => {
        await inTx(rlsDb.appUrl, null, async (c) => {
          const { sql, values } = insertFor(table, a, u);
          const r = await tryQuery(c, sql, values);
          expect(r).toMatchObject({ ok: false, code: '42501' });
          if (!r.ok) expect(r.message).toMatch(/row-level security/);
        });
      },
    );

    it.each(TENANT_TABLES)('%s: UPDATE and DELETE of B rows affect 0 rows', async (table) => {
      await inTxAs(rlsDb.appUrl, a, u, async (c) => {
        const col =
          table === 'agencies'
            ? 'name'
            : table === 'audit_log'
              ? 'action'
              : table === 'invites'
                ? 'email'
                : 'role';
        const val =
          table === 'agencies'
            ? 'hacked'
            : table === 'audit_log'
              ? 'hacked'
              : table === 'invites'
                ? 'h@example.com'
                : 'owner';
        const up = await tryQuery(c, `update ${table} set ${col} = $2 where ${KEY[table]} = $1`, [
          b,
          val,
        ]);
        expect(up).toMatchObject({ ok: true, rowCount: 0 });
        const del = await tryQuery(c, `delete from ${table} where ${KEY[table]} = $1`, [b]);
        expect(del).toMatchObject({ ok: true, rowCount: 0 });
        // Moving an own row into B is blocked by WITH CHECK.
        const move = await tryQuery(
          c,
          `update ${table} set ${KEY[table]} = $1 where ${KEY[table]} = $2`,
          [b, a],
        );
        expect(move.ok).toBe(false);
        if (!move.ok) expect(move.message).toMatch(/row-level security|violates/);
      });
    });
  });
});

describe('T2: tt_app with no tenant context sees nothing and cannot insert', () => {
  it.each(TENANT_TABLES)('%s: zero rows visible, inserts rejected', async (table) => {
    await withClient(t.appUrl, async (c) => {
      const r = await c.query(`select ${KEY[table]} from ${table}`);
      expect(r.rowCount).toBe(0);
      const ins = insertFor(table, A, aOwner.userId);
      await expect(c.query(ins.sql, ins.values)).rejects.toMatchObject({ code: '42501' });
    });
    // Also inside a transaction, and with the context explicitly set to the empty string.
    await inTx(t.appUrl, null, async (c) => {
      expect((await c.query(`select ${KEY[table]} from ${table}`)).rowCount).toBe(0);
      await c.query("select set_config('app.agency_id', '', true)");
      expect((await c.query(`select ${KEY[table]} from ${table}`)).rowCount).toBe(0);
    });
  });

  it('invites and audit_log inserts are refused by privilege (no INSERT grant)', async () => {
    for (const table of ['invites', 'audit_log'] as const) {
      await withClient(t.appUrl, async (c) => {
        const ins = insertFor(table, A, aOwner.userId);
        await expect(c.query(ins.sql, ins.values)).rejects.toMatchObject({ code: '42501' });
      });
    }
  });

  it('users is invisible without context', async () => {
    await withClient(t.appUrl, async (c) => {
      expect((await c.query('select id from users')).rowCount).toBe(0);
    });
  });

  it('a malformed context errors instead of matching anything', async () => {
    await inTx(t.appUrl, null, async (c) => {
      await c.query("select set_config('app.agency_id', 'not-a-uuid', true)");
      await expect(c.query('select agency_id from memberships')).rejects.toMatchObject({
        code: '22P02',
      });
    });
  });
});

describe('T3: the tenant context never leaks through a pooled connection', () => {
  let one: Database;
  beforeAll(async () => {
    one = await createDatabase(
      { DATABASE_URL: t.appUrl, DATABASE_URL_SYSTEM: t.systemUrl },
      { max: 1 },
    );
  });
  afterAll(async () => {
    await one.close();
  });

  const pid = async (): Promise<number> =>
    (await one.app.query<{ p: number }>('select pg_backend_pid() as p')).rows[0]?.p ?? -1;

  it('withTenant(A) then a raw query on the same connection sees no rows', async () => {
    const inside = await one.withTenantNoActor(A, async (c) => {
      const rows = await c.query<{ n: number; p: number }>(
        'select (select count(*) from memberships where agency_id = $1)::int as n, pg_backend_pid() as p',
        [A],
      );
      return rows.rows[0];
    });
    expect(inside?.n).toBeGreaterThan(0);
    const raw = await one.app.query<{ n: number; p: number; ctx: string | null }>(
      "select (select count(*) from memberships)::int as n, pg_backend_pid() as p, current_setting('app.agency_id', true) as ctx",
    );
    expect(raw.rows[0]?.p).toBe(inside?.p);
    expect(raw.rows[0]?.n).toBe(0);
    expect(raw.rows[0]?.ctx ?? '').toBe('');
  });

  it('withTenant(A) then withTenant(B) sees only B', async () => {
    const seen = async (agency: string): Promise<string[]> =>
      one.withTenantNoActor(agency, async (c) => {
        const r = await c.query<{ agency_id: string }>(
          'select distinct agency_id from memberships',
        );
        return r.rows.map((x) => x.agency_id);
      });
    expect(await seen(A)).toEqual([A]);
    expect(await seen(B)).toEqual([B]);
    expect(await seen(A)).toEqual([A]);
  });

  it('a failing callback rolls back and leaves no context behind', async () => {
    const before = await pid();
    await expect(
      one.withTenantNoActor(A, async (c) => {
        await c.query('select 1');
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await pid()).toBe(before);
    const raw = await one.app.query('select count(*)::int as n from memberships');
    expect(raw.rows[0]?.n).toBe(0);
  });

  it('a query error inside withTenant does not poison the connection or the context', async () => {
    await expect(
      one.withTenantNoActor(A, (c) => c.query('select * from no_such_table')),
    ).rejects.toMatchObject({ code: '42P01' });
    const raw = await one.app.query('select count(*)::int as n from memberships');
    expect(raw.rows[0]?.n).toBe(0);
  });

  it('rejects a non-UUID agency id before touching the database', async () => {
    for (const bad of [
      '',
      'x',
      `${A}'; drop table memberships; --`,
      '00000000-0000-0000-0000-00000000000g',
    ]) {
      await expect(one.withTenantNoActor(bad, async () => 'ran')).rejects.toThrow(/UUID/);
    }
    await expect(
      one.withTenantNoActor(undefined as unknown as string, async () => 'ran'),
    ).rejects.toThrow(/UUID/);
  });

  it('an unknown but well-formed agency id sees nothing', async () => {
    const n = await one.withTenantNoActor(
      '00000000-0000-4000-8000-000000000000',
      async (c) => (await c.query('select count(*)::int as n from memberships')).rows[0]?.n,
    );
    expect(n).toBe(0);
  });
});

describe('T4: catalog check that every exposed table is protected (D9)', () => {
  it('finds no problem in the migrated schema, and covers every table the runtime roles can touch', async () => {
    const found = await withClient(t.appUrl, (c) => findRlsProblems(c));
    expect(found).toEqual([]);
    const exposed = await withClient(t.appUrl, (c) => listExposedRelations(c));
    expect(exposed).toEqual([
      'agencies',
      'agency_messaging',
      'audit_log',
      'contacts',
      'conversations',
      'invites',
      'memberships',
      'messages',
      'phone_numbers',
      'suppressions',
      'usage_ledger',
      'users',
    ]);
    // Nothing else in schema public is a table the runtime roles can reach.
    const all = await withClient(t.appUrl, async (c) =>
      (
        await c.query<{ relname: string }>(
          `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public' and c.relkind in ('r','p','v','m','f') order by 1`,
        )
      ).rows.map((r) => r.relname),
    );
    expect(all).toEqual([
      'agencies',
      'agency_messaging',
      'audit_log',
      'contacts',
      'conversations',
      'invites',
      'memberships',
      'message_events',
      'messages',
      'outbox',
      'phone_numbers',
      'schema_migrations',
      'suppressions',
      'usage_ledger',
      'users',
    ]);
  });

  it('users and the agency-keyed tables all have RLS enabled and forced', async () => {
    const r = await withClient(t.appUrl, (c) =>
      c.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `select relname, relrowsecurity, relforcerowsecurity from pg_class
          where relname in ('users','agencies','memberships','invites','audit_log','contacts') and relkind = 'r'`,
      ),
    );
    expect(r.rowCount).toBe(6);
    for (const row of r.rows) {
      expect(row.relrowsecurity, row.relname).toBe(true);
      expect(row.relforcerowsecurity, row.relname).toBe(true);
    }
  });

  describe('the checker reports what is wrong, on deliberately broken tables', () => {
    let scratch: TenancyTestDatabase;
    const KEYED = `agency_id = nullif(current_setting('app.agency_id', true), '')::uuid`;
    beforeAll(async () => {
      scratch = await createTenancyTestDatabase();
      dbs.push(scratch);
    });
    const problemsOf = async (
      setup: string[],
      options?: Parameters<typeof findRlsProblems>[1],
    ): Promise<Record<string, string>> => {
      const found = await withClient(scratch.ownerUrl, async (c) => {
        await c.query('begin');
        try {
          for (const stmt of setup) await c.query(stmt);
          return await findRlsProblems(c, options);
        } finally {
          await c.query('rollback');
        }
      });
      return Object.fromEntries(found.map((f) => [f.object, f.problems.join(' | ')]));
    };
    const keyedTable = (name: string): string[] => [
      `create table ${name} (id int, agency_id uuid not null)`,
      `grant select, insert on ${name} to tt_app`,
      `alter table ${name} enable row level security`,
      `alter table ${name} force row level security`,
    ];
    const ACTOR = '(select internal_actor_access())';
    const MEMBER = `${KEYED} and ${ACTOR} = 'member'`;
    const SYSTEM = `${KEYED} and ${ACTOR} = 'system'`;
    /** The two policies every tenant table carries: members read and write, the system actor reads. */
    const goodPolicy = (name: string): string[] => [
      `create policy p on ${name} for all to tt_app using (${MEMBER}) with check (${MEMBER})`,
      `create policy r on ${name} for select to tt_app using (${SYSTEM})`,
    ];

    it('a keyed table with no RLS, one without FORCE, and one lacking WITH CHECK', async () => {
      const found = await problemsOf([
        'create table naked (id int, agency_id uuid not null)',
        'grant select on naked to tt_app',
        'create table unforced (id int, agency_id uuid not null)',
        'grant select on unforced to tt_app',
        'alter table unforced enable row level security',
        ...goodPolicy('unforced'),
        ...keyedTable('nocheck'),
        `create policy p on nocheck for all to tt_app using (${MEMBER})`,
        `create policy r on nocheck for select to tt_app using (${SYSTEM})`,
        ...keyedTable('wrongpolicy'),
        'create policy p on wrongpolicy for all to tt_app using (true) with check (true)',
        `create policy r on wrongpolicy for select to tt_app using (${SYSTEM})`,
      ]);
      expect(Object.keys(found).sort()).toEqual([
        'table naked',
        'table nocheck',
        'table unforced',
        'table wrongpolicy',
      ]);
      expect(found['table naked']).toMatch(/not enabled/);
      expect(found['table unforced']).toMatch(/not forced/);
      expect(found['table nocheck']).toMatch(
        /WITH CHECK is not the expected tenant predicate: \(none\)/,
      );
      expect(found['table wrongpolicy']).toMatch(
        /USING is not the expected tenant predicate: true/,
      );
    });

    it('a policy with `... OR true` is detected, however it is spaced or cased', async () => {
      const found = await problemsOf([
        ...keyedTable('sneaky'),
        `create policy p on sneaky for all to tt_app using (${MEMBER} OR true) with check (${MEMBER})`,
        `create policy r on sneaky for select to tt_app using (${SYSTEM})`,
        ...keyedTable('sneaky2'),
        `create policy p on sneaky2 for all to tt_app using (${MEMBER}) with check (${MEMBER} or  TRUE)`,
        `create policy r on sneaky2 for select to tt_app using (${SYSTEM})`,
        ...keyedTable('widened'),
        `create policy p on widened for all to tt_app using (agency_id is not null or ${MEMBER}) with check (${MEMBER})`,
        `create policy r on widened for select to tt_app using (${SYSTEM})`,
        ...keyedTable('fine'),
        ...goodPolicy('fine'),
      ]);
      expect(Object.keys(found).sort()).toEqual(['table sneaky', 'table sneaky2', 'table widened']);
      expect(found['table sneaky']).toMatch(/USING is not the expected tenant predicate/);
      expect(found['table sneaky2']).toMatch(/WITH CHECK is not the expected tenant predicate/);
      expect(found['table widened']).toMatch(/USING is not the expected tenant predicate/);
    });

    it('an extra permissive policy for tt_app, a restrictive or non-ALL one, and a missing one', async () => {
      const found = await problemsOf([
        ...keyedTable('extra'),
        ...goodPolicy('extra'),
        'create policy more on extra for select to tt_app using (true)',
        ...keyedTable('restrictive'),
        `create policy p on restrictive as restrictive for all to tt_app using (${MEMBER}) with check (${MEMBER})`,
        `create policy r on restrictive for select to tt_app using (${SYSTEM})`,
        ...keyedTable('selectonly'),
        `create policy r on selectonly for select to tt_app using (${SYSTEM})`,
        `create policy p on selectonly for select to tt_app using (${MEMBER})`,
        `create policy u on selectonly for update to tt_app using (${MEMBER})`,
        ...keyedTable('nopolicy'),
      ]);
      expect(found['table extra']).toMatch(/policy "more"/);
      expect(found['table restrictive']).toMatch(/restrictive/);
      expect(found['table selectonly']).toMatch(/policy "u" is not FOR ALL/);
      expect(found['table selectonly']).toMatch(/no FOR ALL tenant policy applies to tt_app/);
      expect(found['table nopolicy']).toMatch(/no policy applies to tt_app/);
    });

    it('a permissive policy granted to PUBLIC is detected, on a table with or without tt_app privileges', async () => {
      const found = await problemsOf([
        ...keyedTable('leaky'),
        ...goodPolicy('leaky'),
        'create policy open on leaky for select to public using (true)',
        // No privilege for the runtime roles at all, but a policy for everybody.
        'create table hidden (id int)',
        'alter table hidden enable row level security',
        'create policy open on hidden for all to public using (true)',
        // A policy for some other role is not PUBLIC.
        'create table quiet (id int)',
        'alter table quiet enable row level security',
        'create policy mine on quiet for all to current_user using (true)',
      ]);
      expect(found['table leaky']).toMatch(/permissive policy "open" is granted to PUBLIC/);
      expect(found['table hidden']).toMatch(/permissive policy "open" is granted to PUBLIC/);
      expect(found['table quiet']).toBeUndefined();
    });

    it('a new global table granted to tt_app is detected unless it is on the allowlist with a reason', async () => {
      const setup = ['create table plans (id int, name text)', 'grant select on plans to tt_app'];
      const found = await problemsOf(setup);
      expect(found['table plans']).toMatch(/not enabled/);
      expect(found['table plans']).toMatch(/no agency_id column and no known tenant policy/);
      const allowed = await problemsOf(setup, {
        globalTables: { plans: 'price list shared by all agencies' },
      });
      expect(allowed['table plans']).toBeUndefined();
      // The allowlist never excuses a PUBLIC grant.
      const stillBad = await problemsOf([...setup, 'grant select on plans to public'], {
        globalTables: { plans: 'price list shared by all agencies' },
      });
      expect(stillBad['table plans']).toMatch(/PUBLIC holds SELECT/);
    });

    it('column-level privileges, a tt_system privilege, views and foreign-key privileges all put a table in scope', async () => {
      const found = await problemsOf([
        'create table colonly (id int, v int)',
        'grant select (v) on colonly to tt_app',
        'create table sys (id int, agency_id uuid)',
        'grant select on sys to tt_system',
        'create table base (id int)',
        'create view exposed as select * from base',
        'grant select on exposed to tt_app',
        'create table refd (id int primary key)',
        'grant references on refd to tt_app',
        'create table untouched (id int)',
      ]);
      expect(found['table colonly']).toMatch(/not enabled/);
      expect(found['table sys']).toMatch(/tt_system holds a privilege/);
      expect(found['view exposed']).toMatch(/bypass row-level security/);
      expect(found['table refd']).toMatch(/not enabled/);
      expect(found['table untouched']).toBeUndefined();
      expect(found['table base']).toBeUndefined();
    });

    it('the users policy loses its active-membership condition: detected (D4 cannot silently regress)', async () => {
      const found = await problemsOf([
        'drop policy agency_members_only on users',
        `create policy agency_members_only on users for all to tt_app
           using (exists (select 1 from memberships m where m.user_id = users.id and m.${KEYED}))
           with check (false)`,
      ]);
      expect(found['table users']).toMatch(/USING is not the expected tenant predicate/);
      expect(Object.keys(found)).toEqual(['table users']);
    });

    it('a table readable through PUBLIC is in scope even with no grant to tt_app by name', async () => {
      const found = await problemsOf([
        'create table shared (id int)',
        'grant select on shared to public',
      ]);
      expect(found['table shared']).toMatch(/PUBLIC holds SELECT/);
      expect(found['table shared']).toMatch(/not enabled/);
    });

    it('PUBLIC privileges on sequences, functions and columns are detected; extension functions are not', async () => {
      const found = await problemsOf([
        'create sequence open_seq',
        'grant usage on sequence open_seq to public',
        'create function open_fn() returns int language sql as $$ select 1 $$',
        'grant execute on function open_fn() to public',
        'create function closed_fn() returns int language sql as $$ select 1 $$',
        'create table cols (id int, v int)',
        'grant update (v) on cols to public',
      ]);
      expect(found['sequence open_seq']).toMatch(/PUBLIC holds USAGE/);
      expect(found['function open_fn()']).toMatch(/PUBLIC holds EXECUTE/);
      expect(found['function closed_fn()']).toBeUndefined();
      expect(found['table cols']).toMatch(/PUBLIC holds UPDATE \(column v\)/);
      expect(Object.keys(found).filter((k) => k.startsWith('function '))).toEqual([
        'function open_fn()',
      ]);
    });

    it('a function created with the PostgreSQL default (EXECUTE for PUBLIC) is detected', async () => {
      const found = await problemsOf([
        'alter default privileges grant execute on functions to public',
        'create function default_fn() returns int language sql as $$ select 1 $$',
      ]);
      expect(found['function default_fn()']).toMatch(/PUBLIC holds EXECUTE/);
    });
  });
});

describe('T5: tt_app privilege boundaries', () => {
  it('cannot SET ROLE to the owner or tt_system, nor impersonate via SET SESSION AUTHORIZATION', async () => {
    await withClient(t.appUrl, async (c) => {
      for (const role of ['tt_owner', 'tt_system', 'postgres']) {
        await expect(c.query(`set role ${role}`), role).rejects.toMatchObject({ code: '42501' });
      }
      await expect(c.query('set session authorization tt_owner')).rejects.toMatchObject({
        code: '42501',
      });
    });
  });

  it('is neither superuser nor BYPASSRLS, and belongs only to tt_app', async () => {
    await withClient(t.appUrl, async (c) => {
      const me = await c.query<{
        rolsuper: boolean;
        rolbypassrls: boolean;
        rolcreaterole: boolean;
        rolcreatedb: boolean;
      }>(
        'select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb from pg_roles where rolname = current_user',
      );
      expect(me.rows[0]).toEqual({
        rolsuper: false,
        rolbypassrls: false,
        rolcreaterole: false,
        rolcreatedb: false,
      });
      const groups = await c.query<{ rolname: string }>(
        `select r.rolname from pg_auth_members m join pg_roles r on r.oid = m.roleid
          join pg_roles u on u.oid = m.member where u.rolname = current_user order by 1`,
      );
      expect(groups.rows.map((g) => g.rolname)).toEqual(['tt_app']);
    });
  });

  it('group roles are NOLOGIN, NOSUPERUSER, NOBYPASSRLS', async () => {
    await withClient(t.appUrl, async (c) => {
      const r = await c.query(
        `select rolname, rolcanlogin, rolsuper, rolbypassrls from pg_roles where rolname in ('tt_app','tt_system') order by 1`,
      );
      expect(r.rows).toEqual([
        { rolname: 'tt_app', rolcanlogin: false, rolsuper: false, rolbypassrls: false },
        { rolname: 'tt_system', rolcanlogin: false, rolsuper: false, rolbypassrls: false },
      ]);
    });
  });

  it('cannot disable, un-force or alter row level security or policies', async () => {
    await withClient(t.appUrl, async (c) => {
      for (const table of [...TENANT_TABLES, 'users']) {
        for (const stmt of [
          `alter table ${table} disable row level security`,
          `alter table ${table} no force row level security`,
          `drop policy ${table === 'users' ? 'agency_members_only' : 'tenant_isolation'} on ${table}`,
          `create policy sneaky on ${table} for all to tt_app using (true)`,
          `drop table ${table}`,
          `alter table ${table} owner to tt_app`,
        ]) {
          await expect(c.query(stmt), stmt).rejects.toMatchObject({ code: '42501' });
        }
      }
      await expect(c.query('create table public.evil (id int)')).rejects.toMatchObject({
        code: '42501',
      });
    });
  });

  it('cannot bypass policies with row_security = off', async () => {
    await inTxAs(t.appUrl, A, aOwner.userId, async (c) => {
      await c.query('set local row_security = off');
      const r = await tryQuery(c, 'select agency_id from memberships');
      // With row_security off, PostgreSQL errors for non-owners rather than returning unfiltered rows.
      expect(r.ok).toBe(false);
    });
  });

  it('cannot UPDATE, DELETE or TRUNCATE audit_log, even for its own agency', async () => {
    await inTxAs(t.appUrl, A, aOwner.userId, async (c) => {
      for (const stmt of [
        'update audit_log set action = $1',
        'delete from audit_log',
        'truncate audit_log',
        "update audit_log set detail = $1::jsonb where agency_id = current_setting('app.agency_id')::uuid",
      ]) {
        const r = await tryQuery(c, stmt, stmt.includes('$1') ? ['{}'] : []);
        expect(r, stmt).toMatchObject({ ok: false });
        if (!r.ok) expect(r.message).toMatch(/permission denied/);
      }
      expect((await c.query('select 1 from audit_log')).rowCount).toBeGreaterThan(0);
    });
  });

  it('cannot append to audit_log or write invites, memberships or agencies directly', async () => {
    await inTxAs(t.appUrl, A, aOwner.userId, async (c) => {
      for (const stmt of [
        "insert into audit_log (agency_id, action) values (current_setting('app.agency_id')::uuid, 'test.append')",
        "insert into audit_log (agency_id, actor_user_id, action) select current_setting('app.agency_id')::uuid, id, 'test.append' from users limit 1",
        "update memberships set role = 'owner'",
        'update memberships set updated_at = now()',
        'update invites set revoked_at = now()',
        "update agencies set name = 'x'",
        'update agencies set live_sending_enabled = true',
      ]) {
        const r = await tryQuery(c, stmt);
        expect(r, stmt).toMatchObject({ ok: false, code: '42501' });
      }
    });
  });

  it('table privileges are read-only: no INSERT, UPDATE or DELETE anywhere', async () => {
    const rows = await withClient(t.appUrl, (c) =>
      c.query<{ t: string; priv: string; ok: boolean }>(
        `select t, priv, has_table_privilege('tt_app', t, priv) as ok
           from unnest(array['agencies','users','memberships','invites','audit_log']) t,
                unnest(array['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) priv`,
      ),
    );
    const granted = rows.rows
      .filter((r) => r.ok)
      .map((r) => `${r.t}:${r.priv}`)
      .sort();
    // Whole-table privileges only; column-level UPDATE/INSERT grants are listed separately below.
    expect(granted).toEqual([]);
    const cols = await withClient(t.appUrl, (c) =>
      c.query<{ table_name: string; column_name: string; privilege_type: string }>(
        `select table_name, column_name, privilege_type from information_schema.column_privileges
          where grantee = 'tt_app' and table_schema = 'public'
          order by table_name, privilege_type, column_name`,
      ),
    );
    const byKey = new Map<string, string[]>();
    for (const r of cols.rows) {
      const k = `${r.table_name}:${r.privilege_type}`;
      byKey.set(k, [...(byKey.get(k) ?? []), r.column_name]);
    }
    // Read-only: no column of any table is writable by tt_app. All writes go through app_* functions.
    for (const k of byKey.keys()) expect(k, 'only SELECT column grants').toMatch(/:SELECT$/);
    expect(byKey.get('users:SELECT')?.sort()).toEqual([
      'created_at',
      'email',
      'email_verified',
      'id',
    ]);
    expect(byKey.get('invites:SELECT')).not.toContain('token_hash');
  });

  describe('users exposure (the only intended path)', () => {
    it('in agency A context it sees exactly the (id, email, created_at) of people with a membership in A', async () => {
      await inTxAs(t.appUrl, A, aOwner.userId, async (c) => {
        const r = await c.query<{ id: string; email: string }>(
          'select id, email from users order by email',
        );
        const ids = new Set(r.rows.map((x) => x.id));
        expect(ids).toEqual(new Set([aOwner.userId, shared.userId]));
        expect(ids.has(bOwner.userId)).toBe(false);
        const members = await c.query<{ user_id: string }>('select user_id from memberships');
        expect(new Set(members.rows.map((m) => m.user_id))).toEqual(ids);
      });
    });

    it('a person who belongs to both agencies is visible from both; nobody else crosses over', async () => {
      await inTxAs(t.appUrl, B, bOwner.userId, async (c) => {
        const ids = new Set(
          (await c.query<{ id: string }>('select id from users')).rows.map((x) => x.id),
        );
        expect(ids).toEqual(new Set([bOwner.userId, shared.userId]));
      });
    });

    it('auth_subject is never readable, and users cannot be written', async () => {
      await inTxAs(t.appUrl, A, aOwner.userId, async (c) => {
        for (const stmt of [
          'select auth_subject from users',
          'select * from users',
          'update users set email = $1',
          'delete from users',
          "insert into users (auth_subject, email) values ('s', 'e@example.com')",
        ]) {
          const r = await tryQuery(c, stmt, stmt.includes('$1') ? ['e@example.com'] : []);
          expect(r, stmt).toMatchObject({ ok: false });
          if (!r.ok) expect(r.message, stmt).toMatch(/permission denied/);
        }
      });
    });

    it('looking up a user by id from another agency returns nothing', async () => {
      await inTxAs(t.appUrl, A, aOwner.userId, async (c) => {
        expect(
          (await c.query('select id from users where id = $1', [bOwner.userId])).rowCount,
        ).toBe(0);
        expect(
          (await c.query('select id from users where email = $1', [bOwner.email])).rowCount,
        ).toBe(0);
      });
    });
  });
});

describe('T6: tt_system is limited to the enumerated functions', () => {
  const SYSTEM_FUNCTIONS = [
    'system_accept_invite',
    'system_create_agency',
    'system_get_user',
    'system_list_memberships',
    'system_lookup_invite',
    'system_messaging_ingest_inbound',
    'system_messaging_ingest_status',
    'system_outbox_claim',
    'system_outbox_complete',
    'system_outbox_fail',
    'system_outbox_submit',
    'system_revoke_sessions',
    'system_session_issue_time_ms',
    'system_upsert_user',
  ];
  const APP_FUNCTIONS = [
    'app_audit_append',
    'app_change_member_role',
    'app_contact_create',
    'app_contact_delete',
    'app_contact_search',
    'app_contact_update',
    'app_conversation_assign',
    'app_conversation_mark_read',
    'app_invite_member',
    'app_message_reply',
    'app_messaging_set_help_text',
    'app_number_complete',
    'app_number_reserve',
    'app_remove_member',
    'app_rename_agency',
    'app_revoke_invite',
    'app_suppression_add',
    'app_suppression_remove',
  ];
  // Called by the row-level-security policies, which run with the querying role's privileges.
  const POLICY_HELPERS = ['internal_actor_access'];
  /** Pure functions the search indexes of `contacts` are written with: tt_app must hold EXECUTE (migration 0021). */
  const INDEX_FUNCTIONS = [
    'contact_search_fold',
    'contact_search_grams',
    'contact_search_name',
    'contact_search_prefix',
    'contact_search_shard',
    'contact_search_tag',
    'contact_search_text',
  ];

  it('cannot read or write any table directly, including schema_migrations', async () => {
    await withClient(t.systemUrl, async (c) => {
      for (const table of [
        'agencies',
        'users',
        'memberships',
        'invites',
        'audit_log',
        'schema_migrations',
      ]) {
        await expect(c.query(`select * from ${table}`), table).rejects.toMatchObject({
          code: '42501',
        });
        await expect(c.query(`select count(*) from ${table}`), table).rejects.toMatchObject({
          code: '42501',
        });
        await expect(c.query(`delete from ${table}`), table).rejects.toMatchObject({
          code: '42501',
        });
      }
      await expect(
        c.query("insert into audit_log (agency_id, action) values ($1, 'x')", [A]),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(c.query('update memberships set role = $1', ['owner'])).rejects.toMatchObject({
        code: '42501',
      });
    });
  });

  it('has no table privileges at all', async () => {
    const r = await withClient(t.systemUrl, (c) =>
      c.query<{ n: number }>(
        `select count(*)::int as n from information_schema.role_table_grants
          where grantee in ('tt_system', current_user) and table_schema = 'public'`,
      ),
    );
    expect(r.rows[0]?.n).toBe(0);
  });

  it('can execute exactly the enumerated functions among the application functions', async () => {
    const rows = await withClient(t.systemUrl, (c) =>
      c.query<{ proname: string; sys: boolean; app: boolean; definer: boolean; owner: string }>(
        `select p.proname,
                has_function_privilege('tt_system', p.oid, 'EXECUTE') as sys,
                has_function_privilege('tt_app', p.oid, 'EXECUTE') as app,
                p.prosecdef as definer,
                pg_get_userbyid(p.proowner) as owner
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public'
            and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
          order by 1`,
      ),
    );
    const executableBySystem = rows.rows.filter((r) => r.sys).map((r) => r.proname);
    expect(executableBySystem).toEqual(SYSTEM_FUNCTIONS);
    // tt_app can execute exactly the app_* functions and the policy helper: no system function, no trigger,
    // no other helper.
    expect(rows.rows.filter((r) => r.app).map((r) => r.proname)).toEqual(
      [...APP_FUNCTIONS, ...POLICY_HELPERS, ...INDEX_FUNCTIONS].sort(),
    );
    // Every system and app function is SECURITY DEFINER and owned by the table owner.
    const tableOwner = await withClient(t.systemUrl, (c) =>
      c.query<{ o: string }>(
        "select tableowner as o from pg_tables where tablename = 'memberships'",
      ),
    );
    for (const f of rows.rows.filter((r) =>
      [...SYSTEM_FUNCTIONS, ...APP_FUNCTIONS, ...POLICY_HELPERS].includes(r.proname),
    )) {
      expect(f.definer, f.proname).toBe(true);
      expect(f.owner, f.proname).toBe(tableOwner.rows[0]?.o);
    }
    // And each has a pinned search_path.
    const cfg = await withClient(t.systemUrl, (c) =>
      c.query<{ proname: string; proconfig: string[] | null }>(
        `select p.proname, p.proconfig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.prosecdef order by 1`,
      ),
    );
    expect(cfg.rows.map((f) => f.proname)).toEqual(
      [
        ...APP_FUNCTIONS,
        ...POLICY_HELPERS,
        'agencies_require_owner',
        'memberships_keep_owner',
        'memberships_revoke_invites',
        'memberships_unassign_conversations',
        'messages_refuse_suppressed',
        'messages_touch_conversation',
        ...SYSTEM_FUNCTIONS,
      ].sort(),
    );
    for (const f of cfg.rows) {
      // The search function additionally pins custom plans, so its trigram plan never turns generic.
      const expected = ['search_path=pg_catalog, public, pg_temp'];
      if (f.proname === 'app_contact_search') expected.push('plan_cache_mode=force_custom_plan');
      expect(f.proconfig, f.proname).toEqual(expected);
    }
  });

  it('tt_app cannot call any system function; tt_system cannot call trigger functions', async () => {
    await withClient(t.appUrl, async (c) => {
      const calls = [
        ['select * from system_upsert_user($1, $2, $3, $4)', ['i', 's', 'e@example.com', true]],
        ['select * from system_get_user($1)', [aOwner.userId]],
        ['select system_revoke_sessions($1)', [aOwner.userId]],
        ['select * from system_list_memberships($1)', [aOwner.userId]],
        ['select system_create_agency($1, $2, $3)', [aOwner.userId, 'n', 'nn']],
        ['select * from system_lookup_invite($1)', [Buffer.alloc(32)]],
        ['select * from system_accept_invite($1, $2)', [Buffer.alloc(32), aOwner.userId]],
      ] as const;
      for (const [sql, values] of calls) {
        await expect(c.query(sql, [...values]), sql).rejects.toMatchObject({ code: '42501' });
      }
    });
    await withClient(t.systemUrl, async (c) => {
      for (const sql of [
        'select memberships_keep_owner()',
        'select agencies_require_owner()',
        'select memberships_revoke_invites()',
        'select app_remove_member($1)',
        'select app_audit_append($1)',
        'select internal_lock_agency($1)',
      ]) {
        await expect(
          c.query(sql, sql.includes('$1') ? [aOwner.userId] : []),
          sql,
        ).rejects.toMatchObject({
          code: '42501',
        });
      }
    });
    await withClient(t.appUrl, async (c) => {
      for (const sql of [
        'select internal_lock_agency($1)',
        'select internal_actor_context()',
        'select internal_actor_role($1, $1)',
        'select internal_authorize_manager($1, $1)',
        'select normalize_email($1)',
        'select normalize_name($1)',
        'select memberships_keep_owner()',
      ]) {
        await expect(
          c.query(sql, sql.includes('$1') ? [aOwner.userId] : []),
          sql,
        ).rejects.toMatchObject({
          code: '42501',
        });
      }
    });
  });

  it('cannot SET ROLE to the owner or tt_app', async () => {
    await withClient(t.systemUrl, async (c) => {
      for (const role of ['tt_owner', 'tt_app', 'postgres']) {
        await expect(c.query(`set role ${role}`), role).rejects.toMatchObject({ code: '42501' });
      }
    });
  });

  it('system functions do not let a caller read other tenants beyond their documented output', async () => {
    const m = await db.system.listMemberships(shared.userId);
    expect(m.map((x) => x.agencyId).sort()).toEqual([A, B].sort());
    expect(await db.system.listMemberships('00000000-0000-4000-8000-000000000000')).toEqual([]);
  });
});

describe('T6b: the pool wiring uses the intended logins', () => {
  it('app pool connects as the tt_app login and system pool as the tt_system login', async () => {
    const app = await db.app.query<{ u: string }>('select current_user as u');
    const sys = await db.systemPool.query<{ u: string }>('select current_user as u');
    expect(app.rows[0]?.u).toBe('tt_app_test_login');
    expect(sys.rows[0]?.u).toBe('tt_system_test_login');
  });
});
