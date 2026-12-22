import { describe, expect, it } from 'vitest';
import { ACTIONS, PERMISSION_MATRIX, ROLES, can, type Action, type Role } from './index';

/** Written out independently of the implementation: every action, who may do it. */
const EXPECTED: Record<Action, Record<Role, boolean>> = {
  'member.invite': { owner: true, admin: true, agent: false },
  'member.remove': { owner: true, admin: true, agent: false },
  'member.remove_owner': { owner: true, admin: false, agent: false },
  'member.change_role': { owner: true, admin: true, agent: false },
  'agency.update': { owner: true, admin: true, agent: false },
  'agency.transfer_ownership': { owner: true, admin: false, agent: false },
  'campaign.launch': { owner: true, admin: true, agent: false },
  'number.provision': { owner: true, admin: true, agent: false },
  'contact.import': { owner: true, admin: true, agent: false },
  'contact.read': { owner: true, admin: true, agent: true },
  'contact.write': { owner: true, admin: true, agent: false },
  'conversation.reply': { owner: true, admin: true, agent: true },
  'conversation.assign': { owner: true, admin: true, agent: false },
  'conversation.assign_self': { owner: true, admin: true, agent: true },
  'billing.read': { owner: true, admin: true, agent: false },
};

describe('permission matrix', () => {
  it('covers every action with an entry', () => {
    expect(Object.keys(PERMISSION_MATRIX).sort()).toEqual([...ACTIONS].sort());
    expect(Object.keys(EXPECTED).sort()).toEqual([...ACTIONS].sort());
  });

  const pairs = ROLES.flatMap((role) => ACTIONS.map((action) => [role, action] as const));

  it.each(pairs)('can(%s, %s) matches the expected table', (role, action) => {
    expect(can(role, action)).toBe(EXPECTED[action][role]);
  });

  it('gives the owner every action', () => {
    for (const action of ACTIONS) expect(can('owner', action)).toBe(true);
  });

  it('denies admins exactly the ownership actions', () => {
    const denied = ACTIONS.filter((a) => !can('admin', a));
    expect(denied.sort()).toEqual(['agency.transfer_ownership', 'member.remove_owner']);
  });

  it('lets an agent only read contacts, reply and assign to themselves', () => {
    expect(ACTIONS.filter((a) => can('agent', a)).sort()).toEqual([
      'contact.read',
      'conversation.assign_self',
      'conversation.reply',
    ]);
  });

  it('denies unknown roles and actions', () => {
    expect(can('superadmin' as Role, 'contact.read')).toBe(false);
    expect(can('owner', 'nuke.everything' as Action)).toBe(false);
    expect(can('owner', 'toString' as Action)).toBe(false);
  });
});
