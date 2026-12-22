import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Database } from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import { makeUser, newTenancyDb, withClient } from './helpers';

/**
 * D9 / B1: system_revoke_sessions (migration 0016) takes the later of the old cut-off, the database clock and the
 * presented issue time capped at the database clock plus 10 minutes. A NaN, an infinity, an enormous, a negative or
 * a NULL value is treated as absent and can neither raise an error nor move the cut-off. system_session_issue_time_ms
 * never returns a time at or before the cut-off.
 */
const TEN_MIN = 10 * 60_000;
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

const readCutoff = (ownerUrl: string, userId: string): Promise<number> =>
  withClient(
    ownerUrl,
    async (o) =>
      (
        await o.query<{ v: Date }>('select sessions_valid_after as v from users where id = $1', [
          userId,
        ])
      ).rows[0]?.v.getTime() ?? Number.NaN,
  );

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
        const v = await readCutoff(t.ownerUrl, user.userId);
        expect(v).toBeGreaterThanOrEqual((before.rows[0]?.now as Date).getTime() - 1);
        expect(v).toBeLessThanOrEqual((after.rows[0]?.now as Date).getTime());
      });
    },
  );

  it('moves the cut-off to a presented issue time ahead of the clock, capped at 10 minutes', async () => {
    const user = await makeUser(db, 'revoke-ahead');
    await withClient(t.systemUrl, async (c) => {
      const now = (
        await c.query<{ ms: number }>(
          `select (extract(epoch from clock_timestamp())*1000)::float8 as ms`,
        )
      ).rows[0]?.ms as number;
      await c.query('select system_revoke_sessions($1, $2::float8)', [user.userId, now + 300_000]);
      const five = await readCutoff(t.ownerUrl, user.userId);
      expect(five).toBeGreaterThanOrEqual(now + 299_000);
      expect(five).toBeLessThanOrEqual(now + 301_000 + 5_000);
      // A day ahead: capped at the database clock + 10 minutes.
      await c.query('select system_revoke_sessions($1, $2::float8)', [
        user.userId,
        now + 86_400_000,
      ]);
      const capped = await readCutoff(t.ownerUrl, user.userId);
      const after = (
        await c.query<{ ms: number }>(
          `select (extract(epoch from clock_timestamp())*1000)::float8 as ms`,
        )
      ).rows[0]?.ms as number;
      expect(capped).toBeGreaterThanOrEqual(now + TEN_MIN - 1);
      expect(capped).toBeLessThanOrEqual(after + TEN_MIN);
    });
  });

  it('system_session_issue_time_ms is past the cut-off and at the clock when there is none', async () => {
    const user = await makeUser(db, 'issue-time');
    await withClient(t.systemUrl, async (c) => {
      const issue = async (): Promise<number> =>
        (
          await c.query<{ ms: number }>('select system_session_issue_time_ms($1) as ms', [
            user.userId,
          ])
        ).rows[0]?.ms as number;
      const before = (
        await c.query<{ ms: number }>(
          `select (extract(epoch from clock_timestamp())*1000)::float8 as ms`,
        )
      ).rows[0]?.ms as number;
      const none = await issue();
      expect(none).toBeGreaterThanOrEqual(before);
      expect(none).toBeLessThanOrEqual(before + 5_000);
      await c.query('select system_revoke_sessions($1, $2::float8)', [
        user.userId,
        before + 300_000,
      ]);
      const cutoff = await readCutoff(t.ownerUrl, user.userId);
      const ahead = await issue();
      expect(ahead).toBeGreaterThan(cutoff);
      expect(ahead).toBeLessThanOrEqual(cutoff + 1_000);
      const unknown = await c.query<{ ms: number }>(
        `select system_session_issue_time_ms('00000000-0000-4000-8000-000000000000') as ms`,
      );
      expect(Number.isFinite(Number(unknown.rows[0]?.ms))).toBe(true);
    });
  });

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
