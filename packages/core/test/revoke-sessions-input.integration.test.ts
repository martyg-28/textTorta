import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Database } from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import { makeUser, newTenancyDb, withClient } from './helpers';

/**
 * D9: system_revoke_sessions (migration 0015) ignores its second argument, so a NaN, an infinity, an enormous or a
 * NULL value can neither raise an error nor move the cut-off. (0013's `NaN <> NaN` guard did not work in PostgreSQL;
 * 0015 removed the use of the argument altogether.)
 */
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

describe('system_revoke_sessions with hostile second arguments', () => {
  it.each(["'NaN'", "'Infinity'", "'-Infinity'", '1e300', '-1e300', 'null', '0', '1.7e12'])(
    'accepts %s, returns true and sets the cut-off to the database clock',
    async (arg) => {
      const user = await makeUser(db, 'revoke-arg');
      await withClient(t.systemUrl, async (c) => {
        const before = await c.query<{ now: Date }>('select clock_timestamp() as now');
        const res = await c.query<{ ok: boolean }>(
          `select system_revoke_sessions($1, ${arg}::double precision) as ok`,
          [user.userId],
        );
        expect(res.rows[0]?.ok).toBe(true);
        const after = await c.query<{ now: Date }>('select clock_timestamp() as now');
        const row = await withClient(t.ownerUrl, (o) =>
          o.query<{ v: Date }>('select sessions_valid_after as v from users where id = $1', [
            user.userId,
          ]),
        );
        const v = row.rows[0]?.v as Date;
        expect(v.getTime()).toBeGreaterThanOrEqual((before.rows[0]?.now as Date).getTime() - 1);
        expect(v.getTime()).toBeLessThanOrEqual((after.rows[0]?.now as Date).getTime());
      });
    },
  );

  it('never moves the cut-off backwards, and returns false for an unknown user', async () => {
    const user = await makeUser(db, 'revoke-mono');
    await withClient(t.systemUrl, async (c) => {
      await c.query('select system_revoke_sessions($1)', [user.userId]);
      const read = (): Promise<number> =>
        withClient(
          t.ownerUrl,
          async (o) =>
            (
              await o.query<{ v: Date }>(
                'select sessions_valid_after as v from users where id = $1',
                [user.userId],
              )
            ).rows[0]?.v.getTime() ?? Number.NaN,
        );
      const first = await read();
      await c.query(`select system_revoke_sessions($1, '-Infinity'::double precision)`, [
        user.userId,
      ]);
      expect(await read()).toBeGreaterThanOrEqual(first);
      const none = await c.query<{ ok: boolean }>(
        `select system_revoke_sessions('00000000-0000-4000-8000-000000000000', 'NaN'::double precision) as ok`,
      );
      expect(none.rows[0]?.ok).toBe(false);
    });
  });
});
