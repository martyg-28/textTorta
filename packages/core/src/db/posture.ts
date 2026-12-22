import type pg from 'pg';
import { timedQuery } from './query-config';

/** The database facts about the role a pool connects as. Gathered by the database, not read from a URL. */
export interface PoolPosture {
  /** `current_user`. */
  user: string;
  sessionUser: string;
  isSuperuser: boolean;
  bypassRls: boolean;
  createRole: boolean;
  createDb: boolean;
  replication: boolean;
  ownedRelations: number;
  ownedFunctions: number;
  ownedSchemas: number;
  ownsDatabase: boolean;
  /** Every role the user is a member of, directly or through other roles, in name order. */
  memberOf: readonly string[];
  /**
   * The subset of `memberOf` whose privileges the user actually holds without SET ROLE
   * (`pg_has_role(user, role, 'USAGE')`): a membership granted WITH INHERIT FALSE is a member but does
   * not inherit.
   */
  inheritsFrom: readonly string[];
  /**
   * The tenant-context settings that are set to a non-empty value on a FRESH connection, by name. They
   * must all be unset: a value there (for example from `?options=-c app.agency_id=...` or the PGOPTIONS
   * environment variable) would give every raw query a default tenant. Values are never reported.
   */
  presetContext: readonly string[];
}

/** The session settings that carry the tenant context. */
export const CONTEXT_SETTINGS = ['app.agency_id', 'app.user_id', 'app.actor_kind'] as const;

/** The two runtime pools. */
export type PoolName = 'tt_app' | 'tt_system';

/** The group roles the pools must belong to. Production always uses the defaults (tt_app, tt_system). */
export interface GroupRoles {
  app: string;
  system: string;
}

export const DEFAULT_GROUP_ROLES: GroupRoles = { app: 'tt_app', system: 'tt_system' };

/** The runtime posture of a connection is unacceptable. Messages name roles and attributes only. */
export class PostureError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Unsafe database connection:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'PostureError';
    this.problems = problems;
  }
}

/**
 * Everything wrong with a connection that is supposed to be the `group` login. The rule is "an
 * unprivileged member of exactly this group role, owning nothing": whatever the role is called, and
 * however the URL was assembled. `pool` only names the pool in the messages (it is `group` by default).
 */
export function evaluatePosture(
  posture: PoolPosture,
  group: string,
  pool: PoolName = group as PoolName,
): string[] {
  const who = `the ${pool} pool connects as "${posture.user}", which`;
  const problems: string[] = [];
  if (posture.user === '') problems.push(`the ${pool} pool has no current user`);
  if (posture.sessionUser !== posture.user) {
    problems.push(`${who} is not the session user ("${posture.sessionUser}"): a role was switched`);
  }
  if (posture.isSuperuser) problems.push(`${who} is a superuser`);
  if (posture.bypassRls) problems.push(`${who} has BYPASSRLS`);
  if (posture.createRole) problems.push(`${who} has CREATEROLE`);
  if (posture.createDb) problems.push(`${who} has CREATEDB`);
  if (posture.replication) problems.push(`${who} has REPLICATION`);
  if (posture.ownedRelations > 0) {
    problems.push(`${who} owns ${posture.ownedRelations} relation(s) in this database`);
  }
  if (posture.ownedFunctions > 0) {
    problems.push(`${who} owns ${posture.ownedFunctions} function(s) in this database`);
  }
  if (posture.ownedSchemas > 0) {
    problems.push(`${who} owns ${posture.ownedSchemas} schema(s) in this database`);
  }
  if (posture.ownsDatabase) problems.push(`${who} owns the database`);
  if (!posture.memberOf.includes(group)) problems.push(`${who} is not a member of ${group}`);
  else if (!posture.inheritsFrom.includes(group)) {
    problems.push(
      `${who} is a member of ${group} but does not inherit its privileges (pg_has_role USAGE is false)`,
    );
  }
  if (posture.presetContext.length > 0) {
    problems.push(
      `${who} starts with ${posture.presetContext.join(', ')} already set on a fresh connection`,
    );
  }
  const others = posture.memberOf.filter((r) => r !== group);
  if (others.length > 0) {
    problems.push(`${who} is also a member of ${others.join(', ')} (must be only ${group})`);
  }
  return problems;
}

const POSTURE_SQL = `
  SELECT r.rolname AS "user", session_user::text AS "sessionUser",
         r.rolsuper AS "isSuperuser", r.rolbypassrls AS "bypassRls",
         r.rolcreaterole AS "createRole", r.rolcreatedb AS "createDb", r.rolreplication AS "replication",
         (SELECT count(*)::int FROM pg_class c WHERE c.relowner = r.oid) AS "ownedRelations",
         (SELECT count(*)::int FROM pg_proc p WHERE p.proowner = r.oid) AS "ownedFunctions",
         (SELECT count(*)::int FROM pg_namespace n WHERE n.nspowner = r.oid) AS "ownedSchemas",
         EXISTS (SELECT 1 FROM pg_database d WHERE d.datname = current_database() AND d.datdba = r.oid)
           AS "ownsDatabase",
         ARRAY (SELECT g.rolname::text FROM pg_roles g
                 WHERE g.oid <> r.oid AND pg_has_role(r.oid, g.oid, 'MEMBER')
                 ORDER BY g.rolname::text) AS "memberOf",
         ARRAY (SELECT g.rolname::text FROM pg_roles g
                 WHERE g.oid <> r.oid AND pg_has_role(r.oid, g.oid, 'USAGE')
                 ORDER BY g.rolname::text) AS "inheritsFrom",
         ARRAY (SELECT s.name FROM unnest($1::text[]) AS s (name)
                 WHERE coalesce(current_setting(s.name, true), '') <> ''
                 ORDER BY s.name) AS "presetContext"
    FROM pg_roles r WHERE r.rolname = current_user`;

/**
 * Ask the database what the pool's role is. Meant to run on a connection that has not been used yet
 * (the first query of a new pool), because that is where startup parameters show.
 */
export async function readPosture(pool: pg.Pool, queryTimeoutMs?: number): Promise<PoolPosture> {
  const { rows } = await pool.query<PoolPosture>(
    timedQuery(POSTURE_SQL, queryTimeoutMs, [[...CONTEXT_SETTINGS]]),
  );
  const row = rows[0];
  if (!row) throw new PostureError(['the connected role is not visible in pg_roles']);
  return row;
}
