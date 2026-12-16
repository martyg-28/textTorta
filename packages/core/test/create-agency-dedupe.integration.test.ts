import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerAgency, type Database } from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import { makeUser, newTenancyDb, unique, withClient } from './helpers';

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

const slug = (): string => unique('dd').toLowerCase();

describe('create-agency double-submit window (migration 0014)', () => {
  it('returns the same agency inside the window and a new one once the window has passed', async () => {
    const user = await makeUser(db, 'dedupe-window');
    const first = await registerAgency(db, {
      userId: user.userId,
      name: 'Window Co',
      slug: slug(),
      dedupeSeconds: 2,
    });
    const again = await registerAgency(db, {
      userId: user.userId,
      name: ' Window Co ', // the same normalised name
      slug: slug(),
      dedupeSeconds: 2,
    });
    expect(again).toBe(first);

    // Time passes: the first agency was created 3 s ago, longer than the 2 s window.
    await withClient(t.ownerUrl, (c) =>
      c.query(`update agencies set created_at = created_at - interval '3 seconds' where id = $1`, [
        first,
      ]),
    );
    const later = await registerAgency(db, {
      userId: user.userId,
      name: 'Window Co',
      slug: slug(),
      dedupeSeconds: 2,
    });
    expect(later).not.toBe(first);

    // And the new one is itself deduplicated against a repeat.
    expect(
      await registerAgency(db, {
        userId: user.userId,
        name: 'Window Co',
        slug: slug(),
        dedupeSeconds: 2,
      }),
    ).toBe(later);
  });

  it('a real wait works too: the window of 1 second expires', async () => {
    const user = await makeUser(db, 'dedupe-wait');
    const first = await registerAgency(db, {
      userId: user.userId,
      name: 'Wait Co',
      slug: slug(),
      dedupeSeconds: 1,
    });
    await new Promise((r) => setTimeout(r, 1_200));
    const second = await registerAgency(db, {
      userId: user.userId,
      name: 'Wait Co',
      slug: slug(),
      dedupeSeconds: 1,
    });
    expect(second).not.toBe(first);
  });

  it('no window (0) never deduplicates, and another user or another name is never merged', async () => {
    const a = await makeUser(db, 'dedupe-a');
    const b = await makeUser(db, 'dedupe-b');
    const one = await registerAgency(db, { userId: a.userId, name: 'Same', slug: slug() });
    const two = await registerAgency(db, { userId: a.userId, name: 'Same', slug: slug() });
    expect(two).not.toBe(one);
    const other = await registerAgency(db, {
      userId: b.userId,
      name: 'Same',
      slug: slug(),
      dedupeSeconds: 10,
    });
    expect(other).not.toBe(one);
    const named = await registerAgency(db, {
      userId: a.userId,
      name: 'Different',
      slug: slug(),
      dedupeSeconds: 10,
    });
    expect(named).not.toBe(two);
  });
});
