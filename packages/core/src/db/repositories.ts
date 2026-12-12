import type { Role } from '../rbac';
import type { TenantClient } from './pools';

/**
 * Tenant-scoped repositories. Every statement filters by agency_id explicitly; row-level security is
 * the backstop, not the only control. They take the TenantClient handed out by withTenant, so they
 * can only run inside a transaction that carries the tenant context.
 */

export type MembershipStatus = 'active' | 'removed';

export interface MembershipRow {
  agencyId: string;
  userId: string;
  role: Role;
  status: MembershipStatus;
}

interface MembershipDbRow {
  agency_id: string;
  user_id: string;
  role: Role;
  status: MembershipStatus;
}

const toMembership = (r: MembershipDbRow): MembershipRow => ({
  agencyId: r.agency_id,
  userId: r.user_id,
  role: r.role,
  status: r.status,
});

export interface AgencyRow {
  id: string;
  name: string;
  slug: string;
  liveSendingEnabled: boolean;
}

export interface MemberRow {
  userId: string;
  email: string;
  /** Whether the identity provider has verified `email` (never true for an address it did not vouch for). */
  emailVerified: boolean;
  role: Role;
  joinedAt: Date;
}

export const agencies = {
  /** The current agency (column-by-column readable by tt_app), or null when the context does not match. */
  async get(client: TenantClient, agencyId: string): Promise<AgencyRow | null> {
    const { rows } = await client.query<{
      id: string;
      name: string;
      slug: string;
      live_sending_enabled: boolean;
    }>('select id, name, slug, live_sending_enabled from agencies where id = $1', [agencyId]);
    const row = rows[0];
    return row
      ? { id: row.id, name: row.name, slug: row.slug, liveSendingEnabled: row.live_sending_enabled }
      : null;
  },

  /** Rename the current agency (owner or admin; checked by the database, which writes the audit row). */
  async rename(client: TenantClient, name: string): Promise<void> {
    await client.query('select app_rename_agency($1)', [name]);
  },
};

export const memberships = {
  /** The user's membership row (any status). A plain read: the database decides under its own locks. */
  async get(client: TenantClient, agencyId: string, userId: string): Promise<MembershipRow | null> {
    const { rows } = await client.query<MembershipDbRow>(
      `select agency_id, user_id, role, status from memberships
        where agency_id = $1 and user_id = $2`,
      [agencyId, userId],
    );
    return rows[0] ? toMembership(rows[0]) : null;
  },

  /** The user's role in the agency if (and only if) the membership is active. */
  async activeRole(client: TenantClient, agencyId: string, userId: string): Promise<Role | null> {
    const { rows } = await client.query<{ role: Role }>(
      `select role from memberships
        where agency_id = $1 and user_id = $2 and status = 'active'`,
      [agencyId, userId],
    );
    return rows[0]?.role ?? null;
  },

  /**
   * Active members with their email. users is readable by tt_app only for active members of the current
   * agency, so the join cannot show anyone else.
   */
  async listActive(client: TenantClient, agencyId: string): Promise<MemberRow[]> {
    const { rows } = await client.query<{
      user_id: string;
      email: string;
      email_verified: boolean;
      role: Role;
      created_at: Date;
    }>(
      `select m.user_id, u.email, u.email_verified, m.role, m.created_at
         from memberships m join users u on u.id = m.user_id
        where m.agency_id = $1 and m.status = 'active'
        order by m.created_at, m.user_id`,
      [agencyId],
    );
    return rows.map((r) => ({
      userId: r.user_id,
      email: r.email,
      emailVerified: r.email_verified,
      role: r.role,
      joinedAt: r.created_at,
    }));
  },

  async list(client: TenantClient, agencyId: string): Promise<MembershipRow[]> {
    const { rows } = await client.query<MembershipDbRow>(
      `select agency_id, user_id, role, status from memberships
        where agency_id = $1 order by created_at, user_id`,
      [agencyId],
    );
    return rows.map(toMembership);
  },

  /**
   * Change a member's role. The agency and the acting user come from the tenant context; the database
   * re-checks the actor and the role rules and writes the audit row.
   */
  async setRole(client: TenantClient, targetUserId: string, role: Role): Promise<void> {
    await client.query('select app_change_member_role($1, $2)', [targetUserId, role]);
  },

  /** Remove a member (status becomes `removed`); rules and audit row as for setRole. */
  async remove(client: TenantClient, targetUserId: string): Promise<void> {
    await client.query('select app_remove_member($1)', [targetUserId]);
  },
};

export interface InviteRow {
  id: string;
  agencyId: string;
  email: string;
  role: Role;
  expiresAt: Date;
  acceptedAt: Date | null;
  revokedAt: Date | null;
}

interface InviteDbRow {
  id: string;
  agency_id: string;
  email: string;
  role: Role;
  expires_at: Date;
  accepted_at: Date | null;
  revoked_at: Date | null;
}

const toInvite = (r: InviteDbRow): InviteRow => ({
  id: r.id,
  agencyId: r.agency_id,
  email: r.email,
  role: r.role,
  expiresAt: r.expires_at,
  acceptedAt: r.accepted_at,
  revokedAt: r.revoked_at,
});

export const invites = {
  /**
   * Create an invite that expires `ttlDays` from now (database clock), revoking older pending invites for
   * the same address that the actor could have issued. The database normalises the address and writes
   * the audit row. Returns id and expiry.
   */
  async create(
    client: TenantClient,
    input: { email: string; role: Role; tokenHash: Buffer; ttlDays: number },
  ): Promise<{ id: string; expiresAt: Date }> {
    const { rows } = await client.query<{ o_invite_id: string; o_expires_at: Date }>(
      'select o_invite_id, o_expires_at from app_invite_member($1, $2, $3, $4)',
      [input.email, input.role, input.tokenHash, input.ttlDays],
    );
    const row = rows[0];
    if (!row) throw new Error('app_invite_member returned no row');
    return { id: row.o_invite_id, expiresAt: row.o_expires_at };
  },

  async listPending(client: TenantClient, agencyId: string): Promise<InviteRow[]> {
    const { rows } = await client.query<InviteDbRow>(
      `select id, agency_id, email, role, expires_at, accepted_at, revoked_at from invites
        where agency_id = $1 and accepted_at is null and revoked_at is null and expires_at > now()
        order by created_at`,
      [agencyId],
    );
    return rows.map(toInvite);
  },

  /** Revoke a pending invite of the current agency. False when there is no such pending invite. */
  async revoke(client: TenantClient, inviteId: string): Promise<boolean> {
    const { rows } = await client.query<{ revoked: boolean }>(
      'select app_revoke_invite($1) as revoked',
      [inviteId],
    );
    return rows[0]?.revoked === true;
  },
};

export interface AuditEntry {
  id: string;
  agencyId: string;
  actorUserId: string | null;
  action: string;
  detail: Record<string, unknown>;
  createdAt: Date;
}

export const audit = {
  /**
   * Append an audit row for the current agency, attributed by the database to the acting user. `action`
   * must not use a prefix reserved for the database functions (member., invite., agency., system., auth.).
   * `detail` must not contain emails, phone numbers or tokens.
   */
  async append(
    client: TenantClient,
    action: string,
    detail: Record<string, unknown> = {},
  ): Promise<void> {
    await client.query('select app_audit_append($1, $2::jsonb)', [action, JSON.stringify(detail)]);
  },

  async list(client: TenantClient, agencyId: string, limit = 100): Promise<AuditEntry[]> {
    const { rows } = await client.query<{
      id: string;
      agency_id: string;
      actor_user_id: string | null;
      action: string;
      detail: Record<string, unknown>;
      created_at: Date;
    }>(
      `select id, agency_id, actor_user_id, action, detail, created_at from audit_log
        where agency_id = $1 order by id desc limit $2`,
      [agencyId, limit],
    );
    return rows.map((r) => ({
      id: r.id,
      agencyId: r.agency_id,
      actorUserId: r.actor_user_id,
      action: r.action,
      detail: r.detail,
      createdAt: r.created_at,
    }));
  },
};
