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

export const memberships = {
  /** The user's membership row, locked for the rest of the transaction. */
  async getForUpdate(
    client: TenantClient,
    agencyId: string,
    userId: string,
  ): Promise<MembershipRow | null> {
    const { rows } = await client.query<MembershipDbRow>(
      `select agency_id, user_id, role, status from memberships
        where agency_id = $1 and user_id = $2 for update`,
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

  async list(client: TenantClient, agencyId: string): Promise<MembershipRow[]> {
    const { rows } = await client.query<MembershipDbRow>(
      `select agency_id, user_id, role, status from memberships
        where agency_id = $1 order by created_at, user_id`,
      [agencyId],
    );
    return rows.map(toMembership);
  },

  async setRole(client: TenantClient, agencyId: string, userId: string, role: Role): Promise<void> {
    await client.query(
      `update memberships set role = $3, updated_at = now()
        where agency_id = $1 and user_id = $2`,
      [agencyId, userId, role],
    );
  },

  async remove(client: TenantClient, agencyId: string, userId: string): Promise<void> {
    await client.query(
      `update memberships set status = 'removed', updated_at = now()
        where agency_id = $1 and user_id = $2`,
      [agencyId, userId],
    );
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
  /** Insert an invite that expires `ttlDays` from now (database clock). Returns id and expiry. */
  async create(
    client: TenantClient,
    input: {
      agencyId: string;
      email: string;
      role: Role;
      tokenHash: Buffer;
      invitedBy: string;
      ttlDays: number;
    },
  ): Promise<{ id: string; expiresAt: Date }> {
    const { rows } = await client.query<{ id: string; expires_at: Date }>(
      `insert into invites (agency_id, email, role, token_hash, expires_at, invited_by)
       values ($1, $2, $3, $4, now() + make_interval(days => $5::int), $6)
       returning id, expires_at`,
      [input.agencyId, input.email, input.role, input.tokenHash, input.ttlDays, input.invitedBy],
    );
    const row = rows[0];
    if (!row) throw new Error('invite insert returned no row');
    return { id: row.id, expiresAt: row.expires_at };
  },

  /** Revoke still-pending invites for the same address so only the newest link works. */
  async revokePendingForEmail(
    client: TenantClient,
    agencyId: string,
    email: string,
  ): Promise<number> {
    const result = await client.query(
      `update invites set revoked_at = now()
        where agency_id = $1 and email = $2 and accepted_at is null and revoked_at is null`,
      [agencyId, email],
    );
    return result.rowCount ?? 0;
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

  async revoke(client: TenantClient, agencyId: string, inviteId: string): Promise<boolean> {
    const result = await client.query(
      `update invites set revoked_at = now()
        where agency_id = $1 and id = $2 and accepted_at is null and revoked_at is null`,
      [agencyId, inviteId],
    );
    return (result.rowCount ?? 0) > 0;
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
  /** Append an audit row. `detail` must not contain emails, phone numbers or tokens. */
  async append(
    client: TenantClient,
    entry: {
      agencyId: string;
      actorUserId: string | null;
      action: string;
      detail?: Record<string, unknown>;
    },
  ): Promise<void> {
    await client.query(
      `insert into audit_log (agency_id, actor_user_id, action, detail)
       values ($1, $2, $3, $4::jsonb)`,
      [entry.agencyId, entry.actorUserId, entry.action, JSON.stringify(entry.detail ?? {})],
    );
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
