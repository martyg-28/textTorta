import type pg from 'pg';
import type { Role } from '../rbac';
import { mapPgError } from './errors';

export interface MembershipSummary {
  agencyId: string;
  agencyName: string;
  role: Role;
}

export type InviteStatus = 'pending' | 'accepted' | 'revoked' | 'expired';

export interface InviteLookup {
  inviteId: string;
  agencyId: string;
  agencyName: string;
  email: string;
  role: Role;
  expiresAt: Date;
  status: InviteStatus;
}

/** The enumerated cross-tenant operations. tt_system can do nothing else. */
export interface SystemApi {
  /**
   * Create or update the user for an identity-provider subject. `emailVerified` is the provider's
   * assertion about `email` and is stored with it; the two are never written separately.
   */
  upsertUser(
    authSubject: string,
    email: string,
    emailVerified: boolean,
  ): Promise<{ userId: string; email: string; emailVerified: boolean }>;
  /** The user's current email and verified flag, or null when no such user exists (never the auth subject). */
  getUser(
    userId: string,
  ): Promise<{ userId: string; email: string; emailVerified: boolean } | null>;
  listMemberships(userId: string): Promise<MembershipSummary[]>;
  createAgency(input: { userId: string; name: string; slug: string }): Promise<string>;
  lookupInvite(tokenHash: Buffer): Promise<InviteLookup | null>;
  acceptInvite(tokenHash: Buffer, userId: string): Promise<{ agencyId: string; role: Role }>;
}

async function call<R extends pg.QueryResultRow>(
  pool: pg.Pool,
  text: string,
  values: readonly unknown[],
): Promise<R[]> {
  try {
    return (await pool.query<R>(text, [...values])).rows;
  } catch (error) {
    throw mapPgError(error);
  }
}

export function createSystemApi(pool: pg.Pool): SystemApi {
  return {
    async upsertUser(authSubject, email, emailVerified) {
      const rows = await call<{ o_user_id: string; o_email: string; o_email_verified: boolean }>(
        pool,
        'select o_user_id, o_email, o_email_verified from system_upsert_user($1, $2, $3)',
        [authSubject, email, emailVerified],
      );
      const row = rows[0];
      if (!row) throw new Error('system_upsert_user returned no row');
      return { userId: row.o_user_id, email: row.o_email, emailVerified: row.o_email_verified };
    },

    async getUser(userId) {
      const rows = await call<{ o_user_id: string; o_email: string; o_email_verified: boolean }>(
        pool,
        'select o_user_id, o_email, o_email_verified from system_get_user($1)',
        [userId],
      );
      const row = rows[0];
      if (!row) return null;
      return { userId: row.o_user_id, email: row.o_email, emailVerified: row.o_email_verified };
    },

    async listMemberships(userId) {
      const rows = await call<{ o_agency_id: string; o_agency_name: string; o_role: Role }>(
        pool,
        'select o_agency_id, o_agency_name, o_role from system_list_memberships($1)',
        [userId],
      );
      return rows.map((r) => ({
        agencyId: r.o_agency_id,
        agencyName: r.o_agency_name,
        role: r.o_role,
      }));
    },

    async createAgency({ userId, name, slug }) {
      const rows = await call<{ id: string }>(
        pool,
        'select system_create_agency($1, $2, $3) as id',
        [userId, name, slug],
      );
      const row = rows[0];
      if (!row) throw new Error('system_create_agency returned no row');
      return row.id;
    },

    async lookupInvite(tokenHash) {
      const rows = await call<{
        o_invite_id: string;
        o_agency_id: string;
        o_agency_name: string;
        o_email: string;
        o_role: Role;
        o_expires_at: Date;
        o_status: InviteStatus;
      }>(pool, 'select * from system_lookup_invite($1)', [tokenHash]);
      const r = rows[0];
      if (!r) return null;
      return {
        inviteId: r.o_invite_id,
        agencyId: r.o_agency_id,
        agencyName: r.o_agency_name,
        email: r.o_email,
        role: r.o_role,
        expiresAt: r.o_expires_at,
        status: r.o_status,
      };
    },

    async acceptInvite(tokenHash, userId) {
      const rows = await call<{ o_agency_id: string; o_role: Role }>(
        pool,
        'select o_agency_id, o_role from system_accept_invite($1, $2)',
        [tokenHash, userId],
      );
      const row = rows[0];
      if (!row) throw new Error('system_accept_invite returned no row');
      return { agencyId: row.o_agency_id, role: row.o_role };
    },
  };
}
