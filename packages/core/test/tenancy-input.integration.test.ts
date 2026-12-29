import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DomainError,
  inviteMember,
  mapPgError,
  registerAgency,
  renameAgency,
  type Database,
} from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import { makeAgency, makeUser, newTenancyDb, unique } from './helpers';

const dbs: TenancyTestDatabase[] = [];
let db: Database;

beforeAll(async () => {
  ({ db } = await newTenancyDb(dbs));
});

afterAll(async () => {
  await db.close();
  await cleanupTestResources(dbs, []);
});

const BAD = ['a\u0000b', 'a\ud800b', 'a\udc00b'];

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof DomainError ? e.code : `other:${String(e)}`;
  }
}

describe('G9: bad text is a domain error from the services', () => {
  it.each(BAD)('registerAgency refuses %j', async (name) => {
    const u = await makeUser(db, 'text');
    expect(
      await codeOf(registerAgency(db, { userId: u.userId, name, slug: unique('s').toLowerCase() })),
    ).toBe('invalid_input');
  });

  it.each(BAD)('renameAgency refuses %j', async (name) => {
    const a = await makeAgency(db, 'text-rename');
    expect(
      await codeOf(renameAgency(db, { userId: a.owner.userId, agencyId: a.agencyId }, name)),
    ).toBe('invalid_input');
  });

  it.each(BAD)('inviteMember refuses an address containing %j', async (local) => {
    const a = await makeAgency(db, 'text-invite');
    const result = await codeOf(
      inviteMember(
        db,
        { userId: a.owner.userId, agencyId: a.agencyId },
        { email: `${local}@example.com`, role: 'agent' },
      ),
    );
    expect(['invalid_input', 'invalid_email']).toContain(result);
  });
});

describe('G9: defence in depth, the database layer', () => {
  it('maps SQLSTATE 22021 (invalid byte sequence, a NUL) and 22P05 to invalid_input', () => {
    for (const sqlstate of ['22021', '22P05']) {
      const error = Object.assign(new pg.DatabaseError('raw database text', 0, 'error'), {
        code: sqlstate,
      });
      const mapped = mapPgError(error);
      expect(mapped, sqlstate).toBeInstanceOf(DomainError);
      expect((mapped as DomainError).code).toBe('invalid_input');
    }
  });

  it('a NUL that reaches the system functions is a domain error, not a raw 22021', async () => {
    const u = await makeUser(db, 'text-system');
    expect(
      await codeOf(
        db.system.createAgency({
          userId: u.userId,
          name: 'a\u0000b',
          slug: unique('n').toLowerCase(),
        }),
      ),
    ).toBe('invalid_input');
    expect(
      await codeOf(
        db.system.upsertUser(
          'https://issuer.test',
          `sub-${unique('x')}`,
          'a\u0000b@example.com',
          true,
        ),
      ),
    ).toBe('invalid_input');
  });

  it('a NUL that reaches a tenant function is a domain error, not a raw 22021', async () => {
    const a = await makeAgency(db, 'text-tenant');
    expect(
      await codeOf(
        db.withTenant(a.agencyId, a.owner.userId, (c) =>
          c.query('select app_rename_agency($1)', ['a\u0000b']),
        ),
      ),
    ).toBe('invalid_input');
  });
});
