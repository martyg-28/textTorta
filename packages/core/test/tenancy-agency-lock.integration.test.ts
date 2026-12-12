import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RetryableError, type Database, type TenantClient } from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import { addMember, makeTeam, makeUser, newTenancyDb, withClient, type Team } from './helpers';

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;

beforeAll(async () => {
  ({ t, db } = await newTenancyDb(dbs));
  // A throwaway table with a foreign key to agencies, as a future tenant table (contacts, messages) will have.
  await withClient(t.ownerUrl, (c) =>
    c.query(
      'create table fk_probe (id serial primary key, agency_id uuid not null references agencies (id))',
    ),
  );
});

afterAll(async () => {
  await db.close();
  await cleanupTestResources(dbs, []);
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const agencyName = async (agencyId: string): Promise<string | undefined> =>
  (
    await withClient(t.ownerUrl, (c) =>
      c.query<{ name: string }>('select name from agencies where id = $1', [agencyId]),
    )
  ).rows[0]?.name;

describe('F2: the agency lock does not block foreign-key inserts', () => {
  /**
   * Runs `hold` (a manager operation) in a withTenant transaction that stays uncommitted until released,
   * and runs `during` while it is held.
   */
  async function whileHeld(
    team: Team,
    hold: (c: TenantClient) => Promise<void>,
    during: () => Promise<void>,
  ): Promise<void> {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    const manager = db.withTenant(team.agencyId, team.owner.userId, async (c) => {
      await hold(c);
      held();
      await gate;
    });
    manager.catch(() => undefined);
    await holding;
    try {
      await during();
    } finally {
      release();
      await manager;
    }
  }

  /** Inserts rows that reference the agency, each statement with a short lock_timeout. */
  async function fkInserts(agencyId: string): Promise<void> {
    await withClient(t.ownerUrl, async (c) => {
      await c.query("set lock_timeout = '750ms'");
      await c.query('insert into fk_probe (agency_id) values ($1)', [agencyId]);
      // A membership insert is the same kind of statement: FOR KEY SHARE on the agency row.
      const user = await makeUser(db, 'f2-fk');
      await c.query("insert into memberships (agency_id, user_id, role) values ($1, $2, 'agent')", [
        agencyId,
        user.userId,
      ]);
      await c.query(
        "insert into audit_log (agency_id, actor_user_id, action) values ($1, null, 'test.fk_insert')",
        [agencyId],
      );
    });
  }

  const operations: [string, (team: Team, second: string) => (c: TenantClient) => Promise<void>][] =
    [
      [
        'an agency rename',
        () => async (c) => void (await c.query('select app_rename_agency($1)', ['Held'])),
      ],
      [
        'an invite',
        () => async (c) =>
          void (await c.query('select * from app_invite_member($1, $2, $3, 7)', [
            'f2-invite@example.com',
            'agent',
            Buffer.alloc(32, 7),
          ])),
      ],
      [
        'removing an owner (the last-owner trigger path, which also bumps change_seq)',
        (_team, second) => async (c) =>
          void (await c.query('select app_remove_member($1)', [second])),
      ],
    ];

  it.each(operations)(
    'while %s is uncommitted, inserts that reference the agency are not blocked',
    async (_label, makeHold) => {
      const team = await makeTeam(db, t.ownerUrl, 'f2');
      const second = await makeUser(db, 'f2-owner2');
      await addMember(t.ownerUrl, team.agencyId, second.userId, 'owner');
      await whileHeld(team, makeHold(team, second.userId), async () => {
        // Control: a second manager operation on the same agency IS blocked (the lock is really held).
        const blocked = await db
          .withTenant(
            team.agencyId,
            team.owner.userId,
            (c) => c.query('select app_rename_agency($1)', ['Other']),
            {
              lockTimeoutMs: 250,
            },
          )
          .then(
            () => undefined,
            (e: unknown) => e,
          );
        expect(blocked).toBeInstanceOf(RetryableError);
        expect((blocked as RetryableError).code).toBe('lock_timeout');
        await fkInserts(team.agencyId);
      });
      const rows = await withClient(t.ownerUrl, (c) =>
        c.query('select 1 from fk_probe where agency_id = $1', [team.agencyId]),
      );
      expect(rows.rowCount).toBe(1);
    },
  );

  it('audit appends (FOR SHARE) wait for an uncommitted manager operation but not for foreign-key inserts', async () => {
    const team = await makeTeam(db, t.ownerUrl, 'f2-audit');
    await whileHeld(
      team,
      async (c) => void (await c.query('select app_rename_agency($1)', ['Held 2'])),
      async () => {
        const waits = await db
          .withTenant(
            team.agencyId,
            team.agent.userId,
            (c) => c.query('select app_audit_append($1)', ['conversation.replied']),
            { lockTimeoutMs: 250 },
          )
          .then(
            () => 'ok',
            (e: unknown) => (e instanceof RetryableError ? e.code : 'other'),
          );
        expect(waits).toBe('lock_timeout');
        await fkInserts(team.agencyId);
      },
    );
  });

  it('two managers are still strictly serialised', async () => {
    const team = await makeTeam(db, t.ownerUrl, 'f2-serial');
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    const first = db.withTenant(team.agencyId, team.owner.userId, async (c) => {
      await c.query('select app_rename_agency($1)', ['First']);
      held();
      await gate;
      order.push('first commits');
    });
    await holding;
    const second = db.withTenant(team.agencyId, team.admin.userId, async (c) => {
      await c.query('select app_rename_agency($1)', ['Second']);
      order.push('second ran');
    });
    await sleep(200);
    expect(order).toEqual([]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['first commits', 'second ran']);
    expect(await agencyName(team.agencyId)).toBe('Second');
  });
});
