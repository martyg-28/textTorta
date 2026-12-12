import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { e164Rejection, normalizePhone, type Database } from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import { makeAgency, newTenancyDb, withClient } from './helpers';

let t: TenancyTestDatabase;
let db: Database;
const dbs: TenancyTestDatabase[] = [];

beforeAll(async () => {
  ({ t, db } = await newTenancyDb(dbs));
});

afterAll(async () => {
  await db.close();
  await cleanupTestResources(dbs, []);
});

/** A small, seeded generator (mulberry32): the same 5,000 numbers on every run. */
function prng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const digits = (n: number, width: number): string => String(n).padStart(width, '0');

/** What the database function says about each number. */
async function sqlVerdicts(numbers: string[]): Promise<(string | null)[]> {
  return withClient(t.ownerUrl, async (c) => {
    const { rows } = await c.query<{ r: string | null }>(
      `select contact_phone_rejection(p) as r from unnest($1::text[]) with ordinality as u(p, i) order by i`,
      [numbers],
    );
    return rows.map((row) => row.r);
  });
}

describe('phone-rules', () => {
  it('phone-rules: 5,000 generated numbers get the same verdict from TypeScript and SQL', async () => {
    const random = prng(20261212);
    const pick = (list: readonly string[]): string =>
      list[Math.floor(random() * list.length)] as string;
    const interesting = [
      '555',
      '900',
      '976',
      '800',
      '833',
      '844',
      '855',
      '866',
      '877',
      '888',
      '500',
      '521',
      '529',
      '533',
      '544',
      '566',
      '577',
      '588',
      '700',
      '710',
      '211',
      '311',
      '411',
      '511',
      '611',
      '711',
      '811',
      '911',
      '212',
      '415',
    ];
    const numbers: string[] = [];
    while (numbers.length < 5000) {
      // Half of the numbers use codes near the rules (so every rule is hit many times), half are uniform,
      // and some have a leading 0 or 1 or a wrong length.
      const area = random() < 0.5 ? pick(interesting) : digits(Math.floor(random() * 1000), 3);
      const exchange = random() < 0.5 ? pick(interesting) : digits(Math.floor(random() * 1000), 3);
      const line = digits(Math.floor(random() * 10000), 4);
      const shape = random();
      if (shape < 0.05)
        numbers.push(`+1${area}${exchange}${line}`.slice(0, 11 + Math.floor(random() * 3)));
      else if (shape < 0.08) numbers.push(`+2${area}${exchange}${line}`);
      else numbers.push(`+1${area}${exchange}${line}`);
    }
    const sql = await sqlVerdicts(numbers);
    const mismatches: string[] = [];
    const seen = new Set<string>();
    for (const [i, number] of numbers.entries()) {
      const ts = e164Rejection(number);
      seen.add(ts ?? 'accepted');
      if (ts !== sql[i])
        mismatches.push(`${number}: TypeScript ${String(ts)}, SQL ${String(sql[i])}`);
      // The normaliser agrees with the stored-number check on everything it can parse.
      const normalised = normalizePhone(number);
      if (/^\+1\d{10}$/.test(number)) expect(normalised.ok, number).toBe(ts === null);
    }
    expect(mismatches).toEqual([]);
    // The sample exercises every outcome, so agreement is not vacuous.
    expect([...seen].sort()).toEqual(
      [
        'accepted',
        'fictional_area_code',
        'invalid_area_code',
        'invalid_exchange',
        'invalid_format',
        'non_geographic',
        'premium_rate',
        'service_area_code',
        'service_exchange',
        'toll_free',
      ].sort(),
    );
  });

  it('phone-rules: every area code and every exchange gets the same verdict from TypeScript and SQL', async () => {
    const numbers: string[] = [];
    for (let a = 0; a < 1000; a += 1) numbers.push(`+1${digits(a, 3)}2123456`);
    for (let e = 0; e < 1000; e += 1) numbers.push(`+1212${digits(e, 3)}1234`);
    const sql = await sqlVerdicts(numbers);
    expect(numbers.filter((n, i) => e164Rejection(n) !== sql[i])).toEqual([]);
  });

  it('phone-rules: the table CHECK refuses what the function refuses', async () => {
    await withClient(t.ownerUrl, async (c) => {
      const agency = (await makeAgency(db, 'phone-rules')).agencyId;
      await c.query('begin');
      for (const [phone, ok] of [
        ['+14155550123', true],
        ['+18002123456', false],
        ['+15552123456', false],
        ['+12129761234', false],
        ['+14159111234', false],
      ] as const) {
        await c.query('savepoint s');
        const run = c.query(
          "insert into contacts (agency_id, phone_e164, source) values ($1, $2, 'manual')",
          [agency, phone],
        );
        if (ok) await run;
        else
          await expect(run).rejects.toMatchObject({
            code: '23514',
            constraint: 'contacts_phone_e164_check',
          });
        await c.query(ok ? 'release savepoint s' : 'rollback to savepoint s');
      }
      await c.query('rollback');
    });
  });
});
