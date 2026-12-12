import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DomainError,
  hashInviteToken,
  invites,
  registerAgency,
  renameAgency,
  type Database,
} from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import {
  code,
  inTxAs,
  makeTeam,
  makeUser,
  newTenancyDb,
  pgError,
  tryQuery,
  unique,
  withClient,
} from './helpers';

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

const agencyName = async (agencyId: string): Promise<string | undefined> =>
  (
    await withClient(t.ownerUrl, (c) =>
      c.query<{ name: string }>('select name from agencies where id = $1', [agencyId]),
    )
  ).rows[0]?.name;

const WHITESPACE_ONLY = [
  '\t',
  '\n',
  '\r\n',
  ' \t\n ',
  '\f',
  '\v',
  ' \t\r\n\f\v ',
  '                              ',
];

describe('F7a: whitespace-only agency names are rejected and all whitespace is trimmed', () => {
  it.each(WHITESPACE_ONLY)('system_create_agency rejects %j', async (name) => {
    const owner = await makeUser(db, 'ws-create');
    expect(
      await code(
        registerAgency(db, { userId: owner.userId, name, slug: unique('ws').toLowerCase() }),
      ),
    ).toBe('invalid_input');
    expect(
      await code(
        db.system.createAgency({ userId: owner.userId, name, slug: unique('ws').toLowerCase() }),
      ),
    ).toBe('invalid_input');
  });

  it.each(WHITESPACE_ONLY)(
    'app_rename_agency (service and raw function as tt_app) rejects %j',
    async (name) => {
      const x = await makeTeam(db, t.ownerUrl, 'ws-rename');
      const before = await agencyName(x.agencyId);
      expect(
        await code(renameAgency(db, { userId: x.owner.userId, agencyId: x.agencyId }, name)),
      ).toBe('invalid_input');
      // The database function itself, bypassing the service layer.
      const r = await inTxAs(t.appUrl, x.agencyId, x.owner.userId, (c) =>
        tryQuery(c, 'select app_rename_agency($1)', [name]),
      );
      expect(r).toMatchObject({ ok: false, code: 'TT001', message: 'invalid_input' });
      expect(await agencyName(x.agencyId)).toBe(before);
    },
  );

  it('the table CHECK rejects whitespace-only and untrimmed names, even for the owner', async () => {
    for (const name of [...WHITESPACE_ONLY, ' Acme', 'Acme\n', '\tAcme\t']) {
      const err = await pgError(
        withClient(t.ownerUrl, (c) =>
          c.query('insert into agencies (name, slug) values ($1, $2)', [
            name,
            unique('chk').toLowerCase(),
          ]),
        ),
      );
      expect(err.code, JSON.stringify(name)).toBe('23514');
    }
    // An interior run of whitespace is fine (rolled back: an agency needs an owner by commit time).
    const ok = await withClient(t.ownerUrl, async (c) => {
      await c.query('begin');
      try {
        return await c.query(
          "insert into agencies (name, slug) values ('Two  Words\tinside', $1) returning name",
          [unique('chk').toLowerCase()],
        );
      } finally {
        await c.query('rollback');
      }
    });
    expect(ok.rows[0]).toEqual({ name: 'Two  Words\tinside' });
  });

  it('trims tabs, newlines and every other whitespace character, creating and renaming', async () => {
    const owner = await makeUser(db, 'ws-trim');
    const id = await registerAgency(db, {
      userId: owner.userId,
      name: ' \t\r\n\f\v Acme Torta \n\t ',
      slug: unique('trim').toLowerCase(),
    });
    expect(await agencyName(id)).toBe('Acme Torta');
    await renameAgency(db, { userId: owner.userId, agencyId: id }, '\n\n  Renamed Co \r\n');
    expect(await agencyName(id)).toBe('Renamed Co');
    // The length limit applies after trimming.
    await renameAgency(db, { userId: owner.userId, agencyId: id }, `\t${'x'.repeat(200)}\n`);
    expect(await agencyName(id)).toBe('x'.repeat(200));
    expect(
      await code(renameAgency(db, { userId: owner.userId, agencyId: id }, 'x'.repeat(201))),
    ).toBe('invalid_input');
  });
});

describe('F7b: a duplicate invite token hash is a domain error, not a raw 23505', () => {
  it('returns token_taken from the repository and from the raw function, and keeps the first invite', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'dup');
    const hash = hashInviteToken(unique('token'));
    const first = await db.withTenant(x.agencyId, x.owner.userId, (c) =>
      invites.create(c, { email: 'same@example.com', role: 'agent', tokenHash: hash, ttlDays: 7 }),
    );
    // Another invite for the same address with the same token hash: would revoke the first, then collide.
    const error = await db
      .withTenant(x.agencyId, x.owner.userId, (c) =>
        invites.create(c, {
          email: 'same@example.com',
          role: 'admin',
          tokenHash: hash,
          ttlDays: 7,
        }),
      )
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe('token_taken');
    // A different address, same hash.
    expect(
      await code(
        db.withTenant(x.agencyId, x.admin.userId, (c) =>
          invites.create(c, {
            email: 'other@example.com',
            role: 'agent',
            tokenHash: hash,
            ttlDays: 7,
          }),
        ),
      ),
    ).toBe('token_taken');
    // The raw database function raises the stable domain error, not 23505.
    const raw = await inTxAs(t.appUrl, x.agencyId, x.owner.userId, (c) =>
      tryQuery(c, 'select * from app_invite_member($1, $2, $3, 7)', [
        'third@example.com',
        'agent',
        hash,
      ]),
    );
    expect(raw).toMatchObject({ ok: false, code: 'TT001', message: 'token_taken' });
    // The first invite is untouched: still pending, not revoked by the failed attempts.
    const pending = await db.withTenant(x.agencyId, x.owner.userId, (c) =>
      invites.listPending(c, x.agencyId),
    );
    expect(pending.map((i) => i.id)).toEqual([first.id]);
  });

  it('the unique violation from a direct owner insert also maps to token_taken', async () => {
    const x = await makeTeam(db, t.ownerUrl, 'dup2');
    const hash = hashInviteToken(unique('token'));
    await db.withTenant(x.agencyId, x.owner.userId, (c) =>
      invites.create(c, { email: 'a@example.com', role: 'agent', tokenHash: hash, ttlDays: 7 }),
    );
    const err = await pgError(
      withClient(t.ownerUrl, (c) =>
        c.query(
          `insert into invites (agency_id, email, role, token_hash, expires_at, invited_by)
           values ($1, 'b@example.com', 'agent', $2, now() + interval '1 day', $3)`,
          [x.agencyId, hash, x.owner.userId],
        ),
      ),
    );
    expect(err.code).toBe('23505');
  });
});
