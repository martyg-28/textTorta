import { createHash, randomBytes } from 'node:crypto';
import { DomainError, agencies, assertUuid, invites, memberships } from '../db';
import type { Database, TenantClient } from '../db';
import { ROLES, can, type Action, type Role } from '../rbac';

/** Invite links are valid for this many days. */
export const INVITE_TTL_DAYS = 7;

/**
 * Who is acting. Deliberately has no role: the role is always re-read from the database inside the
 * transaction, so a stale or forged role can never grant anything.
 */
export interface Actor {
  userId: string;
  agencyId: string;
}

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const isRole = (value: unknown): value is Role =>
  typeof value === 'string' && (ROLES as readonly string[]).includes(value);

/** sha256 of the token string; the plaintext token is never stored. */
export function hashInviteToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** 32 random bytes, base64url encoded (43 characters). */
export function generateInviteToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Re-read the actor's membership from the database and require an active one whose role may perform
 * `action`. Anyone without an active membership in this agency (removed, or a member of another
 * agency) is refused.
 */
async function requireActor(client: TenantClient, actor: Actor, action: Action): Promise<Role> {
  const role = await memberships.activeRole(client, actor.agencyId, actor.userId);
  if (role === null || !can(role, action)) throw new DomainError('forbidden');
  return role;
}

function requireAllowed(role: Role, action: Action): void {
  if (!can(role, action)) throw new DomainError('forbidden');
}

export interface RegisterAgencyInput {
  userId: string;
  name: string;
  slug: string;
}

/** Create an agency with `userId` as its first owner, atomically, with an audit row. */
export async function registerAgency(db: Database, input: RegisterAgencyInput): Promise<string> {
  const userId = assertUuid(input.userId, 'userId');
  const name = input.name.trim();
  if (name.length < 1 || name.length > 200 || !SLUG_RE.test(input.slug)) {
    throw new DomainError('invalid_input');
  }
  return db.system.createAgency({ userId, name, slug: input.slug });
}

export interface InviteResult {
  inviteId: string;
  /** The plaintext token: returned once, to be delivered to the invitee. Never logged or stored. */
  token: string;
  expiresAt: Date;
}

/**
 * Invite `email` as `role`. The email is normalised and validated by the database (invalid_email,
 * email_not_ascii), the only place that does it. The TypeScript check here is the first line of defence;
 * the database re-checks the actor and the role rules under the agency lock.
 */
export async function inviteMember(
  db: Database,
  actor: Actor,
  input: { email: string; role: Role },
): Promise<InviteResult> {
  const agencyId = assertUuid(actor.agencyId, 'agencyId');
  const userId = assertUuid(actor.userId, 'userId');
  if (!isRole(input.role)) throw new DomainError('invalid_input');
  return db.withTenant(agencyId, userId, async (client) => {
    const actorRole = await requireActor(client, { userId, agencyId }, 'member.invite');
    if (input.role === 'owner') requireAllowed(actorRole, 'agency.transfer_ownership');
    const token = generateInviteToken();
    const created = await invites.create(client, {
      email: input.email,
      role: input.role,
      tokenHash: hashInviteToken(token),
      ttlDays: INVITE_TTL_DAYS,
    });
    return { inviteId: created.id, token, expiresAt: created.expiresAt };
  });
}

/** Accept an invite as `userId` (whose stored email must match the invite). */
export async function acceptInvite(
  db: Database,
  input: { userId: string; token: string },
): Promise<{ agencyId: string; role: Role }> {
  const userId = assertUuid(input.userId, 'userId');
  // A malformed token cannot match anything; refuse it without a round trip.
  if (input.token.length === 0 || input.token.length > 256)
    throw new DomainError('invite_not_found');
  return db.system.acceptInvite(hashInviteToken(input.token), userId);
}

export async function changeRole(
  db: Database,
  actor: Actor,
  input: { targetUserId: string; role: Role },
): Promise<void> {
  const agencyId = assertUuid(actor.agencyId, 'agencyId');
  const userId = assertUuid(actor.userId, 'userId');
  const targetUserId = assertUuid(input.targetUserId, 'targetUserId');
  if (!isRole(input.role)) throw new DomainError('invalid_input');
  await db.withTenant(agencyId, userId, async (client) => {
    const actorRole = await requireActor(client, { userId, agencyId }, 'member.change_role');
    // Nobody changes their own role: owners cannot demote themselves out of the last-owner check and
    // admins cannot promote themselves.
    if (targetUserId === userId) throw new DomainError('forbidden');
    const target = await memberships.get(client, agencyId, targetUserId);
    if (target === null || target.status !== 'active') throw new DomainError('not_found');
    // Granting or taking away ownership is an ownership transfer, owner-only.
    if (target.role === 'owner' || input.role === 'owner') {
      requireAllowed(actorRole, 'agency.transfer_ownership');
    }
    await memberships.setRole(client, targetUserId, input.role);
  });
}

export async function removeMember(
  db: Database,
  actor: Actor,
  input: { targetUserId: string },
): Promise<void> {
  const agencyId = assertUuid(actor.agencyId, 'agencyId');
  const userId = assertUuid(actor.userId, 'userId');
  const targetUserId = assertUuid(input.targetUserId, 'targetUserId');
  await db.withTenant(agencyId, userId, async (client) => {
    const actorRole = await requireActor(client, { userId, agencyId }, 'member.remove');
    const target = await memberships.get(client, agencyId, targetUserId);
    if (target === null || target.status !== 'active') throw new DomainError('not_found');
    if (target.role === 'owner') requireAllowed(actorRole, 'member.remove_owner');
    await memberships.remove(client, targetUserId);
  });
}

/** Rename the agency. Owners and admins only; the database writes the audit row. */
export async function renameAgency(db: Database, actor: Actor, name: string): Promise<void> {
  const agencyId = assertUuid(actor.agencyId, 'agencyId');
  const userId = assertUuid(actor.userId, 'userId');
  await db.withTenant(agencyId, userId, async (client) => {
    await requireActor(client, { userId, agencyId }, 'agency.update');
    await agencies.rename(client, name);
  });
}
