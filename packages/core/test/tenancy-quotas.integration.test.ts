import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, inviteMember, registerAgency, type Database } from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import { addMember, makeAgency, makeUser, newTenancyDb, unique, withClient } from './helpers';

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;
let PENDING: number;
let HOURLY: number;
let AGENCIES: number;

beforeAll(async () => {
  ({ t, db } = await newTenancyDb(dbs));
  // The limits are defined in one place, internal_quota(); the tests read them from it.
  [PENDING, HOURLY, AGENCIES] = await withClient(t.ownerUrl, async (c) => {
    const q = async (name: string): Promise<number> =>
      (await c.query<{ n: number }>('select internal_quota($1) as n', [name])).rows[0]?.n ?? -1;
    return [
      await q('pending_invites_per_agency'),
      await q('invites_per_actor_per_hour'),
      await q('agencies_per_user'),
    ];
  });
});

afterAll(async () => {
  await db.close();
  await cleanupTestResources(dbs, []);
});

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof DomainError ? e.code : `other:${String(e)}`;
  }
}

let n = 0;
const invite = (agencyId: string, userId: string, label = 'q') =>
  inviteMember(db, { agencyId, userId }, { email: `${label}${n++}@example.com`, role: 'agent' });

/** Insert pending invites directly (test setup), created `ageMinutes` ago by `invitedBy`. */
async function seedInvites(
  agencyId: string,
  invitedBy: string,
  count: number,
  ageMinutes: number,
  extra = '',
): Promise<void> {
  await withClient(t.ownerUrl, (c) =>
    c.query(
      `insert into invites (agency_id, email, role, token_hash, expires_at, invited_by, created_at, revoked_at)
       select $1, 'seed' || g || '-' || $5 || '@example.com', 'agent', sha256(convert_to($5 || g::text || random()::text, 'UTF8')),
              now() + interval '7 days', $2, now() - make_interval(mins => $3), ${extra === 'revoked' ? 'now()' : 'null'}
         from generate_series(1, $4) g`,
      [agencyId, invitedBy, ageMinutes, count, unique('seed')],
    ),
  );
}

describe('G1: the quotas are the agreed numbers, defined once', () => {
  it('50 pending invites per agency, 20 invites per actor per hour, 5 agencies per user', () => {
    expect([PENDING, HOURLY, AGENCIES]).toEqual([50, 20, 5]);
  });
});

describe('G1: at most N pending invites per agency', () => {
  it('the invite that would be number N+1 is refused with invite_pending_quota, the Nth is fine', async () => {
    const a = await makeAgency(db, 'quota-pending');
    await seedInvites(a.agencyId, a.owner.userId, PENDING - 1, 120);
    expect(await codeOf(invite(a.agencyId, a.owner.userId))).toBe('ok');
    expect(await codeOf(invite(a.agencyId, a.owner.userId))).toBe('invite_pending_quota');
  });

  it('replacing an invite for the same address at the limit needs no free slot', async () => {
    const a = await makeAgency(db, 'quota-replace');
    await seedInvites(a.agencyId, a.owner.userId, PENDING - 1, 120);
    const same = { email: 'same.person@example.com', role: 'agent' as const };
    expect(
      await codeOf(inviteMember(db, { agencyId: a.agencyId, userId: a.owner.userId }, same)),
    ).toBe('ok');
    expect(
      await codeOf(inviteMember(db, { agencyId: a.agencyId, userId: a.owner.userId }, same)),
    ).toBe('ok');
  });

  it('revoked, expired and accepted invites do not count as pending', async () => {
    const a = await makeAgency(db, 'quota-uncounted');
    await seedInvites(a.agencyId, a.owner.userId, PENDING, 120, 'revoked');
    // Expired (a day ago) and accepted ones, all older than an hour.
    await withClient(t.ownerUrl, (c) =>
      c.query(
        `insert into invites (agency_id, email, role, token_hash, expires_at, accepted_at, invited_by, created_at)
         select $1, 'old' || g || '@example.com', 'agent', sha256(convert_to('old' || g || random()::text, 'UTF8')),
                case when g <= 10 then now() - interval '1 day' else now() + interval '5 days' end,
                case when g > 10 then now() - interval '1 day' end,
                $2, now() - interval '9 days'
           from generate_series(1, 20) g`,
        [a.agencyId, a.owner.userId],
      ),
    );
    expect(await codeOf(invite(a.agencyId, a.owner.userId))).toBe('ok');
  });

  it('is per agency: another agency is unaffected, and so is the same person elsewhere', async () => {
    const full = await makeAgency(db, 'quota-full');
    await seedInvites(full.agencyId, full.owner.userId, PENDING, 120);
    const other = await makeAgency(db, 'quota-other');
    expect(await codeOf(invite(full.agencyId, full.owner.userId))).toBe('invite_pending_quota');
    expect(await codeOf(invite(other.agencyId, other.owner.userId))).toBe('ok');
  });

  it('revoking one frees a slot', async () => {
    const a = await makeAgency(db, 'quota-free');
    await seedInvites(a.agencyId, a.owner.userId, PENDING, 120);
    expect(await codeOf(invite(a.agencyId, a.owner.userId))).toBe('invite_pending_quota');
    await withClient(t.ownerUrl, (c) =>
      c.query(
        `update invites set revoked_at = now() where id = (select id from invites where agency_id = $1 and revoked_at is null limit 1)`,
        [a.agencyId],
      ),
    );
    expect(await codeOf(invite(a.agencyId, a.owner.userId))).toBe('ok');
  });
});

describe('G1: at most N invites created per actor per rolling hour', () => {
  it('the N+1st invite within an hour is refused, the Nth is fine', async () => {
    const a = await makeAgency(db, 'quota-hour');
    await seedInvites(a.agencyId, a.owner.userId, HOURLY - 1, 30, 'revoked');
    expect(await codeOf(invite(a.agencyId, a.owner.userId))).toBe('ok');
    expect(await codeOf(invite(a.agencyId, a.owner.userId))).toBe('invite_rate_quota');
  });

  it('revoked invites still count, because creating them is what is limited', async () => {
    const a = await makeAgency(db, 'quota-hour-revoked');
    await seedInvites(a.agencyId, a.owner.userId, HOURLY, 5, 'revoked');
    expect(await codeOf(invite(a.agencyId, a.owner.userId))).toBe('invite_rate_quota');
  });

  it('the window rolls: invites older than an hour do not count, 59 minutes old ones do', async () => {
    const a = await makeAgency(db, 'quota-roll');
    await seedInvites(a.agencyId, a.owner.userId, HOURLY, 61, 'revoked');
    expect(await codeOf(invite(a.agencyId, a.owner.userId))).toBe('ok');
    const b = await makeAgency(db, 'quota-roll-b');
    await seedInvites(b.agencyId, b.owner.userId, HOURLY, 59, 'revoked');
    expect(await codeOf(invite(b.agencyId, b.owner.userId))).toBe('invite_rate_quota');
  });

  it('counts the actor across all their agencies, and never anyone else', async () => {
    const a = await makeAgency(db, 'quota-actor-a');
    const b = await makeAgency(db, 'quota-actor-b');
    await addMember(t.ownerUrl, b.agencyId, a.owner.userId, 'admin');
    await seedInvites(a.agencyId, a.owner.userId, HOURLY, 10, 'revoked');
    // The same person, in the other agency where they are an admin: refused.
    expect(await codeOf(invite(b.agencyId, a.owner.userId))).toBe('invite_rate_quota');
    // The owner of that agency has invited nobody: fine.
    expect(await codeOf(invite(b.agencyId, b.owner.userId))).toBe('ok');
  });

  it('concurrent invites by one person across agencies cannot slip past the limit', async () => {
    const owner = await makeUser(db, 'quota-race');
    const agencies = await Promise.all(
      [1, 2, 3].map((i) =>
        registerAgency(db, {
          userId: owner.userId,
          name: `Race ${i}`,
          slug: unique('race').toLowerCase(),
        }),
      ),
    );
    const results = await Promise.all(
      Array.from({ length: HOURLY + 10 }, (_, i) =>
        codeOf(invite(agencies[i % 3] as string, owner.userId, 'race')),
      ),
    );
    expect(results.filter((r) => r === 'ok')).toHaveLength(HOURLY);
    expect(results.filter((r) => r === 'invite_rate_quota')).toHaveLength(10);
  });

  it('a refused invite creates nothing and revokes nothing', async () => {
    const a = await makeAgency(db, 'quota-atomic');
    const email = 'keep.me@example.com';
    await inviteMember(
      db,
      { agencyId: a.agencyId, userId: a.owner.userId },
      { email, role: 'agent' },
    );
    await seedInvites(a.agencyId, a.owner.userId, HOURLY, 5, 'revoked');
    const before = await withClient(t.ownerUrl, (c) =>
      c.query(
        'select count(*)::int as n, count(revoked_at)::int as r from invites where agency_id = $1',
        [a.agencyId],
      ),
    );
    expect(
      await codeOf(
        inviteMember(
          db,
          { agencyId: a.agencyId, userId: a.owner.userId },
          { email, role: 'agent' },
        ),
      ),
    ).toBe('invite_rate_quota');
    const after = await withClient(t.ownerUrl, (c) =>
      c.query(
        'select count(*)::int as n, count(revoked_at)::int as r from invites where agency_id = $1',
        [a.agencyId],
      ),
    );
    expect(after.rows).toEqual(before.rows);
  });
});

describe('H4: the hourly quota carries the seconds until the oldest counted invite leaves the window', () => {
  const retryOf = async (p: Promise<unknown>): Promise<number | undefined> => {
    try {
      await p;
    } catch (e) {
      return e instanceof DomainError ? e.retryAfterSeconds : undefined;
    }
    return undefined;
  };

  it('is about 10 minutes when the oldest was created 50 minutes ago', async () => {
    const a = await makeAgency(db, 'quota-retry');
    await seedInvites(a.agencyId, a.owner.userId, 1, 50, 'revoked');
    await seedInvites(a.agencyId, a.owner.userId, HOURLY - 1, 5, 'revoked');
    const seconds = await retryOf(invite(a.agencyId, a.owner.userId));
    expect(seconds).toBeGreaterThan(590);
    expect(seconds).toBeLessThanOrEqual(600);
  });

  it('the other two quotas carry none', async () => {
    const p = await makeAgency(db, 'quota-retry-pending');
    await seedInvites(p.agencyId, p.owner.userId, PENDING, 120);
    expect(await retryOf(invite(p.agencyId, p.owner.userId))).toBeUndefined();
    const u = await makeUser(db, 'quota-retry-agency');
    for (let i = 0; i < AGENCIES; i++) {
      await registerAgency(db, { userId: u.userId, name: 'A', slug: unique('rt').toLowerCase() });
    }
    expect(
      await retryOf(
        registerAgency(db, { userId: u.userId, name: 'A', slug: unique('rt').toLowerCase() }),
      ),
    ).toBeUndefined();
  });
});

describe('G1: at most N agencies created per user', () => {
  const create = (userId: string) =>
    registerAgency(db, { userId, name: 'Another', slug: unique('cap').toLowerCase() });

  it('the N+1st agency is refused, the Nth is fine, and other users are unaffected', async () => {
    const u = await makeUser(db, 'agency-cap');
    for (let i = 0; i < AGENCIES; i++) expect(await codeOf(create(u.userId))).toBe('ok');
    expect(await codeOf(create(u.userId))).toBe('agency_quota');
    const other = await makeUser(db, 'agency-cap-other');
    expect(await codeOf(create(other.userId))).toBe('ok');
  });

  it('counts agencies the user created, not the ones they currently own', async () => {
    const u = await makeUser(db, 'agency-cap-leave');
    const ids: string[] = [];
    for (let i = 0; i < AGENCIES; i++) ids.push(await create(u.userId));
    // Hand over and leave every agency: the user created five and still may not create a sixth.
    const heir = await makeUser(db, 'agency-cap-heir');
    for (const id of ids) {
      await addMember(t.ownerUrl, id, heir.userId, 'owner');
      await withClient(t.ownerUrl, (c) =>
        c.query("update memberships set status = 'removed' where agency_id = $1 and user_id = $2", [
          id,
          u.userId,
        ]),
      );
    }
    expect(await codeOf(create(u.userId))).toBe('agency_quota');
  });

  it('concurrent creations cannot slip past the cap', async () => {
    const u = await makeUser(db, 'agency-cap-race');
    const results = await Promise.all(
      Array.from({ length: AGENCIES + 4 }, () => codeOf(create(u.userId))),
    );
    expect(results.filter((r) => r === 'ok')).toHaveLength(AGENCIES);
    expect(results.filter((r) => r === 'agency_quota')).toHaveLength(4);
  });

  it('a refused creation leaves no agency behind', async () => {
    const u = await makeUser(db, 'agency-cap-clean');
    for (let i = 0; i < AGENCIES; i++) await create(u.userId);
    const slug = unique('refused').toLowerCase();
    expect(await codeOf(registerAgency(db, { userId: u.userId, name: 'Refused', slug }))).toBe(
      'agency_quota',
    );
    const found = await withClient(t.ownerUrl, (c) =>
      c.query('select 1 from agencies where slug = $1', [slug]),
    );
    expect(found.rowCount).toBe(0);
  });
});
