import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  acceptInvite,
  hashInviteToken,
  inviteMember,
  registerAgency,
  removeMember,
  type Database,
  type DomainErrorCode,
} from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import {
  addMember,
  inTx,
  inTxAs,
  makeAgency,
  makeTeam,
  makeUser,
  newTenancyDb,
  pgError,
  unique,
  withClient,
  code,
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

describe('D3: email verification and the single normalisation point', () => {
  it('stores the verified flag as asserted, and updates email and flag together', async () => {
    const sub = unique('sub');
    const first = await db.system.upsertUser(
      'https://issuer.test',
      sub,
      ' First@Example.COM ',
      false,
    );
    expect(first).toMatchObject({ email: 'first@example.com', emailVerified: false });
    const second = await db.system.upsertUser(
      'https://issuer.test',
      sub,
      'second@example.com',
      true,
    );
    expect(second).toEqual({
      userId: first.userId,
      email: 'second@example.com',
      emailVerified: true,
    });
    // G6: a later, unverified assertion does not replace the verified address (see tenancy-verified-email).
    const third = await db.system.upsertUser(
      'https://issuer.test',
      sub,
      'Third@example.com',
      false,
    );
    expect(third).toEqual({
      userId: first.userId,
      email: 'second@example.com',
      emailVerified: true,
    });
  });

  it('the flag defaults to false and the email cannot be stored un-normalised, even by the owner', async () => {
    await withClient(t.ownerUrl, async (c) => {
      const ok = await c.query<{ email_verified: boolean }>(
        "insert into users (auth_subject, email) values ($1, 'plain@example.com') returning email_verified",
        [unique('s')],
      );
      expect(ok.rows[0]?.email_verified).toBe(false);
      for (const bad of ['Upper@example.com', ' pad@example.com', 'josé@example.com']) {
        expect(
          (
            await pgError(
              c.query('insert into users (auth_subject, email) values ($1, $2)', [
                unique('s'),
                bad,
              ]),
            )
          ).code,
          bad,
        ).toMatch(/^(23514|TT001)$/);
      }
    });
  });

  it('normalises in the database: trims, lower-cases ASCII, rejects non-ASCII and malformed addresses', async () => {
    const u = await db.system.upsertUser(
      'https://issuer.test',
      unique('sub'),
      '  MiXeD.Case+Tag@Sub.EXAMPLE.org\t',
      true,
    );
    expect(u.email).toBe('mixed.case+tag@sub.example.org');
    for (const bad of [
      'josé@example.com',
      'user@exämple.com',
      'İ@example.com',
      'ＡＢ@example.com',
      'a@b.com​',
    ]) {
      await expect(
        db.system.upsertUser('https://issuer.test', unique('sub'), bad, true),
        bad,
      ).rejects.toMatchObject({
        code: 'email_not_ascii',
      });
    }
    for (const bad of [
      '',
      '   ',
      'no-at-sign',
      'a@b',
      '@example.com',
      'a b@example.com',
      'a@@example.com',
      `${'x'.repeat(250)}@example.com`,
    ]) {
      await expect(
        db.system.upsertUser('https://issuer.test', unique('sub'), bad, true),
        bad,
      ).rejects.toMatchObject({
        code: 'invalid_email',
      });
    }
    await expect(
      db.system.upsertUser('https://issuer.test', '', 'a@example.com', true),
    ).rejects.toMatchObject({
      code: 'invalid_input',
    });
  });

  it('inviteMember stores the database-normalised address and refuses non-ASCII ones', async () => {
    const { agencyId, owner } = await makeAgency(db, 'norm');
    const actor = { userId: owner.userId, agencyId };
    await inviteMember(db, actor, { email: '  New.Person@EXAMPLE.com ', role: 'agent' });
    const rows = await db.withTenant(agencyId, owner.userId, (c) =>
      c.query<{ email: string }>('select email from invites'),
    );
    expect(rows.rows).toEqual([{ email: 'new.person@example.com' }]);
    expect(await code(inviteMember(db, actor, { email: 'josé@example.com', role: 'agent' }))).toBe(
      'email_not_ascii',
    );
    expect(await code(inviteMember(db, actor, { email: 'nonsense', role: 'agent' }))).toBe(
      'invalid_email',
    );
  });

  it('accepting an invite is refused for an unverified email, and works once the provider verifies it', async () => {
    const { agencyId, owner } = await makeAgency(db, 'verify');
    const sub = unique('sub');
    const addr = `${unique('pending')}@example.com`;
    const invitee = await db.system.upsertUser('https://issuer.test', sub, addr, false);
    const inv = await inviteMember(
      db,
      { userId: owner.userId, agencyId },
      { email: addr, role: 'agent' },
    );
    expect(await code(acceptInvite(db, { userId: invitee.userId, token: inv.token }))).toBe(
      'email_not_verified',
    );
    // The refusal does not consume the invite or create a membership.
    expect((await db.system.lookupInvite(hashInviteToken(inv.token)))?.status).toBe('pending');
    expect(await db.system.listMemberships(invitee.userId)).toEqual([]);
    await db.system.upsertUser('https://issuer.test', sub, addr, true);
    await expect(
      acceptInvite(db, { userId: invitee.userId, token: inv.token }),
    ).resolves.toMatchObject({
      agencyId,
      role: 'agent',
    });
  });

  it('a verified user who presents a different unverified address keeps the verified one and can still use an invite for it', async () => {
    const { agencyId, owner } = await makeAgency(db, 'swap');
    const sub = unique('sub');
    const addr = `${unique('old')}@example.com`;
    const user = await db.system.upsertUser('https://issuer.test', sub, addr, true);
    const inv = await inviteMember(
      db,
      { userId: owner.userId, agencyId },
      { email: addr, role: 'agent' },
    );
    await db.system.upsertUser('https://issuer.test', sub, `${unique('new')}@example.com`, false);
    await expect(
      acceptInvite(db, { userId: user.userId, token: inv.token }),
    ).resolves.toMatchObject({ agencyId, role: 'agent' });
  });
});

describe('D4: users are visible only through an active membership', () => {
  it('a removed member disappears from users, a re-activated one reappears', async () => {
    const x = await makeTeam(db, t.ownerUrl);
    const visible = async (): Promise<string[]> =>
      (
        await inTx(
          t.appUrl,
          x.agencyId,
          (c) => c.query<{ id: string }>('select id from users'),
          x.owner.userId,
        )
      ).rows
        .map((r) => r.id)
        .sort();
    expect(await visible()).toEqual([x.owner.userId, x.admin.userId, x.agent.userId].sort());
    await removeMember(
      db,
      { userId: x.owner.userId, agencyId: x.agencyId },
      { targetUserId: x.agent.userId },
    );
    expect(await visible()).toEqual([x.owner.userId, x.admin.userId].sort());
    const byId = await inTx(
      t.appUrl,
      x.agencyId,
      (c) =>
        c.query('select id, email from users where id = $1 or email = $2', [
          x.agent.userId,
          x.agent.email,
        ]),
      x.owner.userId,
    );
    expect(byId.rowCount).toBe(0);
    const again = await inviteMember(
      db,
      { userId: x.owner.userId, agencyId: x.agencyId },
      { email: x.agent.email, role: 'agent' },
    );
    await acceptInvite(db, { userId: x.agent.userId, token: again.token });
    expect(await visible()).toEqual([x.owner.userId, x.admin.userId, x.agent.userId].sort());
  });

  it('a removed member of agency A who is active in B is visible from B only', async () => {
    const a = await makeTeam(db, t.ownerUrl);
    const b = await makeAgency(db, 'b');
    await addMember(t.ownerUrl, b.agencyId, a.agent.userId, 'agent');
    await removeMember(
      db,
      { userId: a.owner.userId, agencyId: a.agencyId },
      { targetUserId: a.agent.userId },
    );
    // Each agency's owner looks (an actor who is an active member is needed to read anything).
    const seen = async (agencyId: string, viewer: string): Promise<boolean> =>
      (
        await inTxAs(t.appUrl, agencyId, viewer, (c) =>
          c.query('select 1 from users where id = $1', [a.agent.userId]),
        )
      ).rowCount === 1;
    expect(await seen(a.agencyId, a.owner.userId)).toBe(false);
    expect(await seen(b.agencyId, b.owner.userId)).toBe(true);
  });
});

describe('D5: the last-owner guarantee at every isolation level', () => {
  const LEVELS = ['REPEATABLE READ', 'SERIALIZABLE'] as const;

  async function twoOwners(): Promise<{ agencyId: string; a: string; b: string }> {
    const { agencyId, owner } = await makeAgency(db, 'iso');
    const second = await makeUser(db, 'iso2');
    await addMember(t.ownerUrl, agencyId, second.userId, 'owner');
    return { agencyId, a: owner.userId, b: second.userId };
  }
  const activeOwners = async (agencyId: string): Promise<number> =>
    (
      await withClient(t.ownerUrl, (c) =>
        c.query<{ n: number }>(
          "select count(*)::int as n from memberships where agency_id = $1 and role = 'owner' and status = 'active'",
          [agencyId],
        ),
      )
    ).rows[0]?.n ?? -1;

  /**
   * Two sessions at `level`, each with a snapshot taken before either writes. The first removes the
   * other owner and commits; the second then removes the first. Returns what the second one got.
   */
  async function race(
    url: string,
    level: (typeof LEVELS)[number],
    agencyId: string,
    a: string,
    b: string,
    removeVia: (c: pg.Client, target: string) => Promise<unknown>,
  ): Promise<{ firstCommitted: boolean; second: { code: string; message: string } | 'committed' }> {
    const c1 = new pg.Client({ connectionString: url });
    const c2 = new pg.Client({ connectionString: url });
    for (const c of [c1, c2]) c.on('error', () => undefined);
    await Promise.all([c1.connect(), c2.connect()]);
    try {
      for (const [c, user] of [
        [c1, a],
        [c2, b],
      ] as const) {
        await c.query(`begin isolation level ${level}`);
        await c.query(
          "select set_config('app.agency_id', $1, true), set_config('app.user_id', $2, true)",
          [agencyId, user],
        );
      }
      await removeVia(c1, b);
      await c1.query('commit');
      let second: { code: string; message: string } | 'committed';
      try {
        await removeVia(c2, a);
        await c2.query('commit');
        second = 'committed';
      } catch (e) {
        if (!(e instanceof pg.DatabaseError)) throw e;
        second = { code: e.code ?? '', message: e.message };
        await c2.query('rollback');
      }
      return { firstCommitted: true, second };
    } finally {
      await Promise.all([c1.end(), c2.end()]);
    }
  }

  it.each(LEVELS)(
    'as tt_app through the functions, %s: the second removal fails with a serialization error, one owner remains',
    async (level) => {
      const { agencyId, a, b } = await twoOwners();
      const r = await race(t.appUrl, level, agencyId, a, b, (c, target) =>
        c.query('select app_remove_member($1)', [target]),
      );
      expect(r.second).toMatchObject({ code: '40001' });
      expect(await activeOwners(agencyId)).toBe(1);
    },
  );

  it.each(LEVELS)(
    'the trigger alone (direct update by the table owner), %s: the second removal fails, one owner remains',
    async (level) => {
      const { agencyId, a, b } = await twoOwners();
      const r = await race(t.ownerUrl, level, agencyId, a, b, (c, target) =>
        c.query("update memberships set status = 'removed' where agency_id = $1 and user_id = $2", [
          agencyId,
          target,
        ]),
      );
      expect(r.second).toMatchObject({ code: '40001' });
      expect(await activeOwners(agencyId)).toBe(1);
    },
  );

  it.each(LEVELS)('the trigger alone, %s, demotion instead of removal', async (level) => {
    const { agencyId, a, b } = await twoOwners();
    const r = await race(t.ownerUrl, level, agencyId, a, b, (c, target) =>
      c.query("update memberships set role = 'agent' where agency_id = $1 and user_id = $2", [
        agencyId,
        target,
      ]),
    );
    expect(r.second).toMatchObject({ code: '40001' });
    expect(await activeOwners(agencyId)).toBe(1);
  });
});

describe('D10: definer hardening and create-agency validation', () => {
  it('every SECURITY DEFINER function pins pg_temp last in its search_path', async () => {
    const rows = await withClient(t.appUrl, (c) =>
      c.query<{ proname: string; proconfig: string[] | null }>(
        `select p.proname, p.proconfig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.prosecdef order by 1`,
      ),
    );
    expect(rows.rowCount).toBeGreaterThanOrEqual(14);
    for (const r of rows.rows) {
      const sp = (r.proconfig ?? []).find((s) => s.startsWith('search_path='));
      expect(sp, r.proname).toMatch(/^search_path=pg_catalog, public, pg_temp$/);
    }
  });

  it('runtime roles cannot create temporary tables, and PUBLIC has no TEMPORARY privilege', async () => {
    for (const url of [t.appUrl, t.systemUrl]) {
      await withClient(url, async (c) => {
        expect((await pgError(c.query('create temporary table shadow (id int)'))).code).toBe(
          '42501',
        );
        expect((await pgError(c.query('create table public.shadow (id int)'))).code).toBe('42501');
      });
    }
    const acl = await withClient(t.appUrl, (c) =>
      c.query<{ priv: string }>(
        `select a.privilege_type as priv from pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
          where d.datname = current_database() and a.grantee = 0`,
      ),
    );
    expect(acl.rows.map((r) => r.priv)).not.toContain('TEMPORARY');
    expect(acl.rows.map((r) => r.priv)).toEqual(['CONNECT']);
  });

  it('system_create_agency validates its arguments with domain codes instead of FK or CHECK errors', async () => {
    const owner = await makeUser(db, 'v');
    const slug = unique('v').toLowerCase();
    const attempt = (
      user: string,
      name: string,
      s: string,
    ): Promise<DomainErrorCode | 'ok' | 'other'> =>
      code(db.system.createAgency({ userId: user, name, slug: s }));
    expect(await attempt(owner.userId, 'Fine', slug)).toBe('ok');
    expect(await attempt(owner.userId, 'Again', slug)).toBe('slug_taken');
    expect(
      await attempt('00000000-0000-4000-8000-0000000000dd', 'Ghost', unique('g').toLowerCase()),
    ).toBe('not_found');
    for (const name of ['', '   ', 'x'.repeat(201)]) {
      expect(await attempt(owner.userId, name, unique('n').toLowerCase()), name).toBe(
        'invalid_input',
      );
    }
    for (const bad of ['', 'Has Caps', '-lead', 'trail-', 'a'.repeat(70), 'under_score', 'a b']) {
      expect(await attempt(owner.userId, 'Name', bad), bad).toBe('invalid_input');
    }
    // NULL arguments, bypassing the TypeScript layer entirely.
    for (const args of [
      [null, 'Name', unique('z').toLowerCase()],
      [owner.userId, null, unique('z').toLowerCase()],
      [owner.userId, 'Name', null],
    ]) {
      const e = await pgError(db.systemPool.query('select system_create_agency($1, $2, $3)', args));
      expect(e).toEqual({ code: 'TT001', message: 'invalid_input' });
    }
    const count = await withClient(t.ownerUrl, (c) =>
      c.query<{ n: number }>('select count(*)::int as n from agencies where slug = $1', [slug]),
    );
    expect(count.rows[0]?.n).toBe(1);
    // registerAgency's own pre-check and the database agree.
    await expect(
      registerAgency(db, { userId: owner.userId, name: 'X', slug: 'Bad Slug' }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });
});
