import { createHash, randomBytes } from 'node:crypto';
import { DomainError, agencies, isUuid, invites, memberships } from '../db';
import type { AgencyRow, Database, InviteRow, MemberRow, TenantClient } from '../db';
import { AGENCY_SLUG_RE } from '../domain';
import { can, isRole, type Action, type Role } from '../rbac';
import { isCleanText } from '../text';

/** Invite links are valid for this many days. */
export const INVITE_TTL_DAYS = 7;

/**
 * Who is acting. Deliberately has no role: withTenant resolves it from the database inside the
 * transaction (an active membership is required), so a stale or forged role can never grant anything.
 */
export interface Actor {
  userId: string;
  agencyId: string;
}

/** sha256 of the token string; the plaintext token is never stored. */
export function hashInviteToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** 32 random bytes, base64url encoded (43 characters). */
export function generateInviteToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * A normalised UUID, or DomainError('invalid_input'): services take ids from callers that may hold
 * anything, and a malformed id must be a clean domain error, never a raw 22P02 or a TypeError.
 */
function uuidArg(value: unknown): string {
  if (!isUuid(value)) throw new DomainError('invalid_input');
  return value.toLowerCase();
}

/** The acting user's role, as resolved by withTenant from an active membership, if it may do `action`. */
function requireActor(client: TenantClient, action: Action): Role {
  if (client.role === null || !can(client.role, action)) throw new DomainError('forbidden');
  return client.role;
}

function requireAllowed(role: Role, action: Action): void {
  if (!can(role, action)) throw new DomainError('forbidden');
}

export interface RegisterAgencyInput {
  userId: string;
  name: string;
  slug: string;
  /**
   * When above zero, a registration by the same user with the same normalised name within this many seconds
   * returns that agency instead of creating another (a double submit). Leave unset when the caller chose the
   * address: it is already unique.
   */
  dedupeSeconds?: number;
}

/** Create an agency with `userId` as its first owner, atomically, with an audit row. */
export async function registerAgency(db: Database, input: RegisterAgencyInput): Promise<string> {
  const userId = uuidArg(input.userId);
  if (typeof input.name !== 'string' || typeof input.slug !== 'string') {
    throw new DomainError('invalid_input');
  }
  if (!AGENCY_SLUG_RE.test(input.slug) || !isCleanText(input.name))
    throw new DomainError('invalid_input');
  // The database trims all whitespace and enforces the length (invalid_input).
  const name = input.name;
  const dedupeSeconds = input.dedupeSeconds ?? 0;
  if (!Number.isInteger(dedupeSeconds) || dedupeSeconds < 0 || dedupeSeconds > 60) {
    throw new DomainError('invalid_input');
  }
  return db.system.createAgency({ userId, name, slug: input.slug, dedupeSeconds });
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
  const agencyId = uuidArg(actor.agencyId);
  const userId = uuidArg(actor.userId);
  if (!isRole(input.role)) throw new DomainError('invalid_input');
  if (typeof input.email !== 'string') throw new DomainError('invalid_email');
  if (!isCleanText(input.email)) throw new DomainError('invalid_input');
  return db.withTenantRetry(agencyId, userId, async (client) => {
    const actorRole = requireActor(client, 'member.invite');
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
  const userId = uuidArg(input.userId);
  // A malformed token cannot match anything; refuse it without a round trip.
  if (typeof input.token !== 'string' || input.token.length === 0 || input.token.length > 256) {
    throw new DomainError('invite_not_found');
  }
  return db.system.acceptInvite(hashInviteToken(input.token), userId);
}

export async function changeRole(
  db: Database,
  actor: Actor,
  input: { targetUserId: string; role: Role },
): Promise<void> {
  const agencyId = uuidArg(actor.agencyId);
  const userId = uuidArg(actor.userId);
  const targetUserId = uuidArg(input.targetUserId);
  if (!isRole(input.role)) throw new DomainError('invalid_input');
  await db.withTenantRetry(agencyId, userId, async (client) => {
    const actorRole = requireActor(client, 'member.change_role');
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
  const agencyId = uuidArg(actor.agencyId);
  const userId = uuidArg(actor.userId);
  const targetUserId = uuidArg(input.targetUserId);
  await db.withTenantRetry(agencyId, userId, async (client) => {
    const actorRole = requireActor(client, 'member.remove');
    const target = await memberships.get(client, agencyId, targetUserId);
    if (target === null || target.status !== 'active') throw new DomainError('not_found');
    if (target.role === 'owner') requireAllowed(actorRole, 'member.remove_owner');
    await memberships.remove(client, targetUserId);
  });
}

/** Rename the agency. Owners and admins only; the database writes the audit row. */
export async function renameAgency(db: Database, actor: Actor, name: string): Promise<void> {
  if (typeof name !== 'string' || !isCleanText(name)) throw new DomainError('invalid_input');
  const agencyId = uuidArg(actor.agencyId);
  const userId = uuidArg(actor.userId);
  await db.withTenantRetry(agencyId, userId, async (client) => {
    requireActor(client, 'agency.update');
    await agencies.rename(client, name);
  });
}

/**
 * Revoke a pending invite of the agency. Owners and admins only, and only an owner may revoke an owner
 * invite (the database enforces both under the agency lock). Returns false when there is no such pending
 * invite (unknown, already accepted or already revoked); an invite of another agency is not visible.
 */
export async function revokeInvite(
  db: Database,
  actor: Actor,
  input: { inviteId: string },
): Promise<boolean> {
  const agencyId = uuidArg(actor.agencyId);
  const userId = uuidArg(actor.userId);
  const inviteId = uuidArg(input.inviteId);
  return db.withTenantRetry(agencyId, userId, async (client) => {
    requireActor(client, 'member.invite');
    return invites.revoke(client, inviteId);
  });
}

export interface AgencyView extends AgencyRow {
  /** The acting user's role in this agency. */
  role: Role;
}

/** The agency the actor belongs to (any active member), with the actor's role. */
export async function getAgency(db: Database, actor: Actor): Promise<AgencyView> {
  const agencyId = uuidArg(actor.agencyId);
  const userId = uuidArg(actor.userId);
  return db.withTenantRetry(agencyId, userId, async (client) => {
    const agency = await agencies.get(client, agencyId);
    if (agency === null || client.role === null) throw new DomainError('forbidden');
    return { ...agency, role: client.role };
  });
}

/** The active members of the agency with their emails. Any active member may read the list. */
export async function listMembers(db: Database, actor: Actor): Promise<MemberRow[]> {
  const agencyId = uuidArg(actor.agencyId);
  const userId = uuidArg(actor.userId);
  return db.withTenantRetry(agencyId, userId, (client) => memberships.listActive(client, agencyId));
}

/** Pending invites of the agency. Owners and admins only: the list shows invitee addresses. */
export async function listPendingInvites(db: Database, actor: Actor): Promise<InviteRow[]> {
  const agencyId = uuidArg(actor.agencyId);
  const userId = uuidArg(actor.userId);
  return db.withTenantRetry(agencyId, userId, async (client) => {
    requireActor(client, 'member.invite');
    return invites.listPending(client, agencyId);
  });
}
export * from './contacts';
