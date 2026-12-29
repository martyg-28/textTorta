import type pg from 'pg';
import type { Role } from '../rbac';
import { DatabaseUnavailableError, mapPgError } from './errors';
import { timedQuery } from './query-config';

/** Per-transaction limits for system calls, applied with SET LOCAL semantics like the tenant ones. */
export interface SystemTimeouts {
  lockTimeoutMs: number;
  idleInTransactionTimeoutMs: number;
  statementTimeoutMs: number;
}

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
   * Create or update the user for a subject of one identity provider: the pair (issuer, subject) identifies the
   * person, so the same subject from another issuer is another user. `emailVerified` is the provider's
   * assertion about `email` and is stored with it; the two are never written separately.
   */
  upsertUser(
    authIssuer: string,
    authSubject: string,
    email: string,
    emailVerified: boolean,
  ): Promise<{ userId: string; email: string; emailVerified: boolean }>;
  /**
   * The user's current email and verified flag, or null when no such user exists (never the auth subject).
   * `sessionsValidAfterMs` is the sign-out cut-off in Unix milliseconds (-Infinity when there is none): a
   * session issued at or before it is revoked.
   */
  getUser(userId: string): Promise<{
    userId: string;
    email: string;
    emailVerified: boolean;
    sessionsValidAfterMs: number;
  } | null>;
  /**
   * Revoke every session of the user issued before now (sign-out everywhere). False when no such user. The
   * cut-off is the later of the old cut-off, the database clock and the presented session issue time capped at
   * the database clock plus 10 minutes (so a validly sealed cookie issued slightly ahead of the database clock
   * is revoked too, and no hostile value can push the cut-off further). A NULL, NaN, infinite or absurd
   * `sessionIssuedAtMs` is ignored.
   */
  revokeSessions(userId: string, sessionIssuedAtMs?: number): Promise<boolean>;
  /**
   * The database clock in Unix milliseconds: the one clock session issue times and sign-out cut-offs share.
   * `queryTimeoutMs` is a client-side limit on each statement of the call (for the readiness probe), so a
   * black-holed connection is abandoned instead of waited on.
   */
  databaseTimeMs(queryTimeoutMs?: number): Promise<number>;
  /**
   * The issue time (Unix ms) for a new session of this user: the database clock, or one millisecond past the
   * user's sign-out cut-off when that is later, so a sign-in right after a sign-out is never behind the cut-off.
   */
  sessionIssueTimeMs(userId: string): Promise<number>;
  listMemberships(userId: string): Promise<MembershipSummary[]>;
  /**
   * Create an agency with the user as owner. With `dedupeSeconds` above zero, an agency this user created with
   * the same normalised name within that many seconds is returned instead (a double submit).
   */
  createAgency(input: {
    userId: string;
    name: string;
    slug: string;
    dedupeSeconds?: number;
  }): Promise<string>;
  lookupInvite(tokenHash: Buffer): Promise<InviteLookup | null>;
  acceptInvite(tokenHash: Buffer, userId: string): Promise<{ agencyId: string; role: Role }>;
}

/**
 * Run one system function in its own short transaction with lock, idle-in-transaction and statement timeouts
 * set locally (so they end with it, like withTenant). Without them a call blocked on an agency lock held by a
 * stuck transaction would wait forever and hold a pooled connection while it did. A lock timeout (55P03), a
 * serialization failure (40001) or a deadlock (40P01) comes back as the retryable error; a pool that cannot
 * hand out a connection in time as DatabaseUnavailableError.
 */
export async function callSystem<R extends pg.QueryResultRow>(
  pool: pg.Pool,
  timeouts: SystemTimeouts,
  text: string,
  values: readonly unknown[],
  queryTimeoutMs?: number,
): Promise<R[]> {
  // With a client-side limit every statement of the call carries it (a black-holed connection must end the call).
  const q = <T extends pg.QueryResultRow = pg.QueryResultRow>(
    c: pg.PoolClient,
    sql: string,
    params?: unknown[],
  ): Promise<pg.QueryResult<T>> =>
    queryTimeoutMs === undefined
      ? c.query<T>(sql, params)
      : c.query<T>(timedQuery(sql, queryTimeoutMs, params));
  let client: pg.PoolClient;
  try {
    client = await pool.connect();
  } catch (cause) {
    throw new DatabaseUnavailableError({ cause });
  }
  let broken: Error | undefined;
  const onClientError = (error: Error): void => {
    broken ??= error;
  };
  client.on('error', onClientError);
  try {
    await q(client, 'BEGIN');
    try {
      await q(
        client,
        `select set_config('lock_timeout', $1, true),
                set_config('idle_in_transaction_session_timeout', $2, true),
                set_config('statement_timeout', $3, true)`,
        [
          String(timeouts.lockTimeoutMs),
          String(timeouts.idleInTransactionTimeoutMs),
          String(timeouts.statementTimeoutMs),
        ],
      );
      const result = await q<R>(client, text, [...values]);
      const committed = await q(client, 'COMMIT');
      if (committed.command !== 'COMMIT') {
        throw new Error(
          'a system function ran but its transaction was rolled back by the database',
        );
      }
      return result.rows;
    } catch (error) {
      if (broken === undefined) {
        try {
          await q(client, 'ROLLBACK');
        } catch (rollbackError) {
          broken = rollbackError instanceof Error ? rollbackError : new Error('rollback failed');
        }
      }
      throw mapPgError(error);
    }
  } finally {
    client.removeListener('error', onClientError);
    if (broken !== undefined) client.on('error', () => undefined);
    client.release(broken);
  }
}

export function createSystemApi(pool: pg.Pool, timeouts: SystemTimeouts): SystemApi {
  return {
    async upsertUser(authIssuer, authSubject, email, emailVerified) {
      const rows = await callSystem<{
        o_user_id: string;
        o_email: string;
        o_email_verified: boolean;
      }>(
        pool,
        timeouts,
        'select o_user_id, o_email, o_email_verified from system_upsert_user($1, $2, $3, $4)',
        [authIssuer, authSubject, email, emailVerified],
      );
      const row = rows[0];
      if (!row) throw new Error('system_upsert_user returned no row');
      return { userId: row.o_user_id, email: row.o_email, emailVerified: row.o_email_verified };
    },

    async getUser(userId) {
      const rows = await callSystem<{
        o_user_id: string;
        o_email: string;
        o_email_verified: boolean;
        o_sessions_valid_after_ms: number | string;
      }>(
        pool,
        timeouts,
        'select o_user_id, o_email, o_email_verified, o_sessions_valid_after_ms from system_get_user($1)',
        [userId],
      );
      const row = rows[0];
      if (!row) return null;
      return {
        userId: row.o_user_id,
        email: row.o_email,
        emailVerified: row.o_email_verified,
        // node-postgres returns float8 as a number, but '-Infinity' arrives as a string on some versions.
        sessionsValidAfterMs: Number(row.o_sessions_valid_after_ms),
      };
    },

    async revokeSessions(userId, sessionIssuedAtMs) {
      const notBefore =
        sessionIssuedAtMs !== undefined && Number.isFinite(sessionIssuedAtMs)
          ? sessionIssuedAtMs
          : null;
      const rows = await callSystem<{ revoked: boolean }>(
        pool,
        timeouts,
        'select system_revoke_sessions($1, $2::float8) as revoked',
        [userId, notBefore],
      );
      return rows[0]?.revoked === true;
    },

    async databaseTimeMs(queryTimeoutMs) {
      const rows = await callSystem<{ ms: number | string }>(
        pool,
        timeouts,
        'select (extract(epoch from clock_timestamp()) * 1000)::float8 as ms',
        [],
        queryTimeoutMs,
      );
      const ms = Number(rows[0]?.ms);
      if (!Number.isFinite(ms)) throw new Error('the database returned no time');
      return ms;
    },

    async sessionIssueTimeMs(userId) {
      const rows = await callSystem<{ ms: number | string }>(
        pool,
        timeouts,
        'select system_session_issue_time_ms($1) as ms',
        [userId],
      );
      const ms = Number(rows[0]?.ms);
      if (!Number.isFinite(ms)) throw new Error('the database returned no time');
      return ms;
    },

    async listMemberships(userId) {
      const rows = await callSystem<{ o_agency_id: string; o_agency_name: string; o_role: Role }>(
        pool,
        timeouts,
        'select o_agency_id, o_agency_name, o_role from system_list_memberships($1)',
        [userId],
      );
      return rows.map((r) => ({
        agencyId: r.o_agency_id,
        agencyName: r.o_agency_name,
        role: r.o_role,
      }));
    },

    async createAgency({ userId, name, slug, dedupeSeconds = 0 }) {
      const rows = await callSystem<{ id: string }>(
        pool,
        timeouts,
        'select system_create_agency($1, $2, $3, $4::int) as id',
        [userId, name, slug, dedupeSeconds],
      );
      const row = rows[0];
      if (!row) throw new Error('system_create_agency returned no row');
      return row.id;
    },

    async lookupInvite(tokenHash) {
      const rows = await callSystem<{
        o_invite_id: string;
        o_agency_id: string;
        o_agency_name: string;
        o_email: string;
        o_role: Role;
        o_expires_at: Date;
        o_status: InviteStatus;
      }>(pool, timeouts, 'select * from system_lookup_invite($1)', [tokenHash]);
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
      const rows = await callSystem<{ o_agency_id: string; o_role: Role }>(
        pool,
        timeouts,
        'select o_agency_id, o_role from system_accept_invite($1, $2)',
        [tokenHash, userId],
      );
      const row = rows[0];
      if (!row) throw new Error('system_accept_invite returned no row');
      return { agencyId: row.o_agency_id, role: row.o_role };
    },
  };
}
