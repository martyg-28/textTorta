import { describe, expect, it } from 'vitest';
import { evaluatePosture, type PoolPosture } from './posture';

const clean = (group: 'tt_app' | 'tt_system'): PoolPosture => ({
  user: `${group}_login`,
  sessionUser: `${group}_login`,
  isSuperuser: false,
  bypassRls: false,
  createRole: false,
  createDb: false,
  replication: false,
  ownedRelations: 0,
  ownedFunctions: 0,
  ownedSchemas: 0,
  ownsDatabase: false,
  memberOf: [group],
  inheritsFrom: [group],
  presetContext: [],
});

describe('evaluatePosture', () => {
  it.each(['tt_app', 'tt_system'] as const)(
    'accepts an unprivileged %s member that owns nothing',
    (g) => {
      expect(evaluatePosture(clean(g), g)).toEqual([]);
    },
  );

  // Superuser, BYPASSRLS and REPLICATION roles cannot be created by the non-superuser test owner, so
  // these three are covered here with the facts a database would report, not against a live role.
  it.each([
    ['a superuser', { isSuperuser: true }, /is a superuser/],
    ['BYPASSRLS', { bypassRls: true }, /has BYPASSRLS/],
    ['REPLICATION', { replication: true }, /has REPLICATION/],
    ['CREATEROLE', { createRole: true }, /has CREATEROLE/],
    ['CREATEDB', { createDb: true }, /has CREATEDB/],
    ['owning relations', { ownedRelations: 2 }, /owns 2 relation/],
    ['owning functions', { ownedFunctions: 1 }, /owns 1 function/],
    ['owning a schema', { ownedSchemas: 1 }, /owns 1 schema/],
    ['owning the database', { ownsDatabase: true }, /owns the database/],
    ['an empty user', { user: '', sessionUser: '' }, /no current user/],
    ['a switched role', { sessionUser: 'someone_else' }, /not the session user/],
    ['no membership', { memberOf: [] }, /not a member of tt_app/],
    ['the wrong group', { memberOf: ['tt_system'] }, /not a member of tt_app/],
    [
      'an extra direct role',
      { memberOf: ['tt_app', 'pg_read_all_data'] },
      /also a member of pg_read_all_data/,
    ],
    ['both groups', { memberOf: ['tt_app', 'tt_system'] }, /also a member of tt_system/],
    [
      'a membership that does not inherit',
      { inheritsFrom: [] },
      /does not inherit its privileges \(pg_has_role USAGE is false\)/,
    ],
    [
      'a preset tenant context',
      { presetContext: ['app.agency_id', 'app.user_id'] },
      /starts with app\.agency_id, app\.user_id already set/,
    ],
  ] as const)('rejects %s', (_label, change, expected) => {
    const problems = evaluatePosture({ ...clean('tt_app'), ...change }, 'tt_app');
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join('\n')).toMatch(expected);
  });

  it('judges by what the database reports, never by the name', () => {
    for (const user of ['tt_owner', 'postgres', 'perfectly_innocent_name']) {
      expect(
        evaluatePosture(
          { ...clean('tt_app'), user, sessionUser: user, isSuperuser: true },
          'tt_app',
        ),
      ).toHaveLength(1);
      expect(evaluatePosture({ ...clean('tt_app'), user, sessionUser: user }, 'tt_app')).toEqual(
        [],
      );
    }
  });

  it('reports every problem at once', () => {
    const problems = evaluatePosture(
      { ...clean('tt_app'), isSuperuser: true, createDb: true, memberOf: [] },
      'tt_app',
    );
    expect(problems).toHaveLength(3);
  });
});
