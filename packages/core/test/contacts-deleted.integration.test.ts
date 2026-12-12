import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createContact, deleteContact, type Database } from '../src';
import { cleanupTestResources, findRlsProblems, type TenancyTestDatabase } from '../src/testing';
import {
  asActor,
  inTx,
  inTxAs,
  makeTeam,
  newTenancyDb,
  tryQuery,
  withClient,
  type Team,
} from './helpers';

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;
let A: Team;
let softDeletedId: string;
let liveId: string;

beforeAll(async () => {
  ({ t, db } = await newTenancyDb(dbs));
  A = await makeTeam(db, t.ownerUrl, 'softdel');
  const owner = asActor(A.owner.userId, A.agencyId);
  softDeletedId = (await createContact(db, owner, { phone: '+14155550111', firstName: 'Gone' })).id;
  liveId = (await createContact(db, owner, { phone: '+14155550112', firstName: 'Here' })).id;
  await deleteContact(db, owner, softDeletedId);
});

afterAll(async () => {
  await db.close();
  await cleanupTestResources(dbs, []);
});

describe('K5: soft-deleted contacts', () => {
  it('K5: tt_app cannot read a soft-deleted contact by any query, as a member or as the system actor', async () => {
    const member = await inTxAs(t.appUrl, A.agencyId, A.owner.userId, async (c) => {
      const all = await tryQuery(c, 'select id from contacts');
      const byId = await tryQuery(c, 'select id from contacts where id = $1', [softDeletedId]);
      const flagged = await tryQuery(c, 'select id from contacts where deleted_at is not null');
      const byPhone = await tryQuery(
        c,
        'select id, first_name, phone_e164 from contacts where phone_e164 = $1',
        ['+14155550111'],
      );
      const counted = await tryQuery(
        c,
        'select count(*)::int as n from contacts where first_name = $1',
        ['Gone'],
      );
      return { all, byId, flagged, byPhone, counted };
    });
    expect(member.all).toMatchObject({ ok: true, rows: [{ id: liveId }] });
    expect(member.byId).toMatchObject({ ok: true, rows: [] });
    expect(member.flagged).toMatchObject({ ok: true, rows: [] });
    expect(member.byPhone).toMatchObject({ ok: true, rows: [] });
    expect(member.counted).toMatchObject({ ok: true, rows: [{ n: 0 }] });
    const system = await withClient(t.appUrl, async (c) => {
      await c.query('begin');
      await c.query("select set_config('app.agency_id', $1, true)", [A.agencyId]);
      await c.query("select set_config('app.actor_kind', 'system', true)");
      const rows = await c.query('select id from contacts order by id');
      await c.query('rollback');
      return rows.rows;
    });
    expect(system).toEqual([{ id: liveId }]);
  });

  it('K5: the row is still there for the owner role, so the policy hides it rather than removing it', async () => {
    const rows = await withClient(t.ownerUrl, (c) =>
      c.query<{ id: string; deleted_at: Date | null }>(
        'select id, deleted_at from contacts where agency_id = $1 order by created_at',
        [A.agencyId],
      ),
    );
    expect(rows.rows.map((r) => [r.id, r.deleted_at !== null])).toEqual([
      [softDeletedId, true],
      [liveId, false],
    ]);
  });

  it('K5: the catalog check knows the contacts policies exactly and flags one without deleted_at IS NULL', async () => {
    expect(await withClient(t.appUrl, (c) => findRlsProblems(c))).toEqual([]);
    const weakened = await inTx(t.ownerUrl, null, async (c) => {
      await c.query('drop policy tenant_isolation on contacts');
      await c.query(
        `create policy tenant_isolation on contacts for all to tt_app
           using (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid
                  and (select public.internal_actor_access()) = 'member')
           with check (agency_id = nullif(current_setting('app.agency_id', true), '')::uuid
                       and (select public.internal_actor_access()) = 'member')`,
      );
      return findRlsProblems(c);
    });
    expect(weakened).toHaveLength(1);
    expect(weakened[0]?.object).toBe('table contacts');
    expect(weakened[0]?.problems.join(' ')).toMatch(/USING is not the expected tenant predicate/);
  });

  it('K5: both read policies say deleted_at IS NULL', async () => {
    const rows = await withClient(t.ownerUrl, (c) =>
      c.query<{ polname: string; q: string }>(
        `select polname, pg_get_expr(polqual, polrelid) as q from pg_policy
          where polrelid = 'contacts'::regclass and polname <> 'owner_access' order by polname`,
      ),
    );
    expect(rows.rows).toHaveLength(2);
    for (const row of rows.rows) expect(row.q).toContain('deleted_at IS NULL');
  });
});
