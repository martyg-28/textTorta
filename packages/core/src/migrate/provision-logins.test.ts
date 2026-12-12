import { describe, expect, it } from 'vitest';
import { adoptionProblems, type ExistingRoleFacts } from './provision-logins';

const plain: ExistingRoleFacts = {
  name: 'app_login',
  isSuperuser: false,
  bypassRls: false,
  createRole: false,
  createDb: false,
  replication: false,
  memberOf: ['tt_app'],
  ownsObjects: false,
};

describe('adoptionProblems', () => {
  it('accepts a plain login that is in the target group only, or in no group yet', () => {
    expect(adoptionProblems(plain, 'tt_app', 'admin')).toEqual([]);
    expect(adoptionProblems({ ...plain, memberOf: [] }, 'tt_app', 'admin')).toEqual([]);
  });

  // The test owner is not a superuser, so SUPERUSER, BYPASSRLS and REPLICATION roles cannot be created
  // in the integration tests; these three are covered with the facts a cluster would report.
  it.each([
    ['SUPERUSER', { isSuperuser: true }],
    ['BYPASSRLS', { bypassRls: true }],
    ['REPLICATION', { replication: true }],
    ['CREATEROLE', { createRole: true }],
    ['CREATEDB', { createDb: true }],
  ] as const)('refuses a role with %s', (attribute, change) => {
    const problems = adoptionProblems({ ...plain, ...change }, 'tt_app', 'admin');
    expect(problems.join()).toContain(attribute);
  });

  it('refuses a role that owns objects, belongs to other roles, or is the admin connection', () => {
    expect(adoptionProblems({ ...plain, ownsObjects: true }, 'tt_app', 'admin')).toEqual([
      'owns objects',
    ]);
    expect(
      adoptionProblems({ ...plain, memberOf: ['tt_app', 'pg_monitor'] }, 'tt_app', 'admin'),
    ).toEqual(['is a member of other roles (pg_monitor)']);
    expect(adoptionProblems({ ...plain, memberOf: ['tt_system'] }, 'tt_app', 'admin')).toEqual([
      'is a member of other roles (tt_system)',
    ]);
    expect(adoptionProblems(plain, 'tt_app', 'app_login')).toEqual([
      'is the role of the admin connection itself',
    ]);
  });
});
