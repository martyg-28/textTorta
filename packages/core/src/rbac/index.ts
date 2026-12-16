export const ROLES = ['owner', 'admin', 'agent'] as const;
export type Role = (typeof ROLES)[number];

/** True for one of the three role names (untyped input is never trusted to be one). */
export const isRole = (value: unknown): value is Role =>
  typeof value === 'string' && (ROLES as readonly string[]).includes(value);

export const ACTIONS = [
  'member.invite',
  'member.remove',
  'member.remove_owner',
  'member.change_role',
  'agency.update',
  'agency.transfer_ownership',
  'campaign.launch',
  'number.provision',
  'contact.import',
  'contact.read',
  'contact.write',
  'conversation.reply',
  'conversation.assign',
  'conversation.assign_self',
  'billing.read',
] as const;
export type Action = (typeof ACTIONS)[number];

/**
 * The permission matrix as data: for every action, the roles allowed to perform it. Typed as a Record
 * over Action, so adding an action without deciding who may do it does not compile.
 *
 * - owner: everything.
 * - admin: everything except transferring ownership and removing owners.
 * - agent: read and search contacts (not create, edit or delete them), reply, and assign a conversation to themselves only.
 */
export const PERMISSION_MATRIX: Readonly<Record<Action, readonly Role[]>> = {
  'member.invite': ['owner', 'admin'],
  'member.remove': ['owner', 'admin'],
  'member.remove_owner': ['owner'],
  'member.change_role': ['owner', 'admin'],
  'agency.update': ['owner', 'admin'],
  'agency.transfer_ownership': ['owner'],
  'campaign.launch': ['owner', 'admin'],
  'number.provision': ['owner', 'admin'],
  'contact.import': ['owner', 'admin'],
  'contact.read': ['owner', 'admin', 'agent'],
  'contact.write': ['owner', 'admin'],
  'conversation.reply': ['owner', 'admin', 'agent'],
  'conversation.assign': ['owner', 'admin'],
  'conversation.assign_self': ['owner', 'admin', 'agent'],
  'billing.read': ['owner', 'admin'],
};

/** Pure permission check. Unknown roles or actions (for example from untyped input) are denied. */
export function can(role: Role, action: Action): boolean {
  if (!Object.hasOwn(PERMISSION_MATRIX, action)) return false;
  return (PERMISSION_MATRIX[action] as readonly string[]).includes(role);
}
