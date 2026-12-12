import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { createDatabase, type Database } from '../src';
import {
  cleanupTestResources,
  createTenancyTestDatabase,
  type TenancyTestDatabase,
} from '../src/testing';
import { makeTeam, newTenancyDb, tryQuery, withClient, type Team } from './helpers';

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;
let A: Team;

beforeAll(async () => {
  ({ t, db } = await newTenancyDb(dbs));
  A = await makeTeam(db, t.ownerUrl, 'col-a');
});

afterAll(async () => {
  await db.close();
  await cleanupTestResources(dbs, []);
});

interface Ctx {
  agency?: string;
  user?: string;
  kind?: string;
}

/** Hand-written SQL as tt_app: the context settings set by the test itself, always rolled back. */
async function asContext<T>(url: string, ctx: Ctx, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  return withClient(url, async (c) => {
    await c.query('begin');
    try {
      for (const [name, value] of [
        ['app.agency_id', ctx.agency],
        ['app.user_id', ctx.user],
        ['app.actor_kind', ctx.kind],
      ] as const) {
        if (value !== undefined) await c.query('select set_config($1, $2, true)', [name, value]);
      }
      return await fn(c);
    } finally {
      await c.query('rollback').catch(() => undefined);
    }
  });
}

describe('F8: column-level SELECT on agencies', () => {
  const COLUMNS = ['change_seq', 'created_at', 'id', 'live_sending_enabled', 'name', 'slug'];

  it('tt_app has no table-wide SELECT on agencies, only the current columns', async () => {
    const r = await withClient(t.appUrl, async (c) => {
      const table = await c.query<{ ok: boolean }>(
        "select has_table_privilege('tt_app', 'agencies', 'SELECT') as ok",
      );
      const cols = await c.query<{ column_name: string }>(
        `select column_name from information_schema.column_privileges
          where grantee = 'tt_app' and table_schema = 'public' and table_name = 'agencies'
            and privilege_type = 'SELECT' order by column_name`,
      );
      const all = await c.query<{ attname: string }>(
        `select attname from pg_attribute
          where attrelid = 'agencies'::regclass and attnum > 0 and not attisdropped
          order by attname`,
      );
      return { table: table.rows[0]?.ok, cols: cols.rows.map((x) => x.column_name), all: all.rows };
    });
    expect(r.table).toBe(false);
    expect(r.cols).toEqual(COLUMNS);
    // created_by (0008) exists but is deliberately not granted: only the database functions read it.
    expect(r.all.map((x) => x.attname)).toEqual([...COLUMNS, 'created_by'].sort());
  });

  it('the agency row is still readable through the granted columns, with a context', async () => {
    const rows = await asContext(
      t.appUrl,
      { agency: A.agencyId, user: A.owner.userId, kind: 'user' },
      async (c) =>
        (
          await c.query<{ id: string; name: string }>(
            'select id, name, slug, live_sending_enabled, change_seq, created_at from agencies',
          )
        ).rows,
    );
    expect(rows.map((r) => r.id)).toEqual([A.agencyId]);
  });

  it('a column added later is not readable by tt_app until someone grants it', async () => {
    const scratch = await createTenancyTestDatabase();
    dbs.push(scratch);
    const d = await createDatabase(
      { DATABASE_URL: scratch.appUrl, DATABASE_URL_SYSTEM: scratch.systemUrl },
      { max: 2 },
    );
    let team: Team;
    try {
      team = await makeTeam(d, scratch.ownerUrl, 'act-col');
    } finally {
      await d.close();
    }
    await withClient(scratch.ownerUrl, async (c) => {
      await c.query('alter table agencies add column provider_api_key text');
      await c.query('update agencies set provider_api_key = $1', ['not-a-real-key']);
    });
    const ctx = { agency: team.agencyId, user: team.owner.userId, kind: 'user' };
    await asContext(scratch.appUrl, ctx, async (c) => {
      expect(await tryQuery(c, 'select provider_api_key from agencies')).toMatchObject({
        ok: false,
        code: '42501',
      });
      // select * would include it, so it is refused as a whole: the ungranted column cannot leak by accident.
      expect(await tryQuery(c, 'select * from agencies')).toMatchObject({
        ok: false,
        code: '42501',
      });
      expect(await tryQuery(c, 'select id, name from agencies')).toMatchObject({
        ok: true,
        rowCount: 1,
      });
    });
  });
});
