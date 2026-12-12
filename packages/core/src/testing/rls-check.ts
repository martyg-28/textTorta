import type pg from 'pg';

/**
 * Catalog audit of tenant isolation. It looks at what the database says, not at what migrations meant:
 *
 *  - EVERY relation in schema public on which tt_app or tt_system holds any privilege (directly, through
 *    PUBLIC, or on a single column) must have ENABLE and FORCE ROW LEVEL SECURITY;
 *  - the policies that apply to tt_app on it must be exactly the known tenant predicate (compared
 *    normalised against an allowlist, so `... OR true` fails), granted to tt_app alone;
 *  - tt_system must hold no table privilege (it works only through definer functions);
 *  - no permissive policy may be granted to PUBLIC on any table in schema public;
 *  - PUBLIC may hold no privilege on any table, sequence or function in schema public.
 *
 * Objects that belong to an extension are skipped (pgcrypto and pg_trgm install functions with the
 * default PUBLIC EXECUTE into public; they have no tenant data).
 */

export interface RlsProblem {
  /** Human-readable object, for example `table memberships` or `function f(uuid)`. */
  object: string;
  problems: string[];
}

/**
 * Tables that are deliberately global (no tenant column, no policy). Each needs a written reason. A
 * table here is exempt from the row-level-security and policy rules only; it may still hold nothing for
 * PUBLIC. Empty today: `users` is global but has forced RLS and a policy, so it is not exempt.
 */
export const INTENTIONALLY_GLOBAL_TABLES: Readonly<Record<string, string>> = {};

export interface RlsCheckOptions {
  /** Defaults to INTENTIONALLY_GLOBAL_TABLES. Table name to the reason it is global. */
  globalTables?: Readonly<Record<string, string>>;
}

/**
 * Whitespace-insensitive, case-insensitive form of a policy expression as printed by pg_get_expr, with
 * the `public.` qualification (which depends on the session search_path) removed. Parentheses are kept,
 * so an expression that merely looks similar does not compare equal.
 */
export function normaliseExpression(expression: string | null): string {
  return (expression ?? '')
    .replace(/\s+/g, '')
    .replace(/public\./gi, '')
    .toLowerCase();
}

const tenantPredicate = (column: string): string =>
  normaliseExpression(
    `(${column} = (NULLIF(current_setting('app.agency_id'::text, true), ''::text))::uuid)`,
  );

interface KnownPolicy {
  using: string;
  withCheck: string;
}

/** The only policies tt_app may be subject to, by the kind of table. */
const KNOWN_POLICIES = {
  /** A table with an agency_id column. */
  agencyKeyed: { using: tenantPredicate('agency_id'), withCheck: tenantPredicate('agency_id') },
  /** The agencies table itself, keyed by id. */
  agencies: { using: tenantPredicate('id'), withCheck: tenantPredicate('id') },
  /** users: global, visible only through an active membership in the current agency; never writable. */
  users: {
    using: normaliseExpression(`(EXISTS ( SELECT 1
   FROM memberships m
  WHERE ((m.user_id = users.id) AND (m.agency_id = (NULLIF(current_setting('app.agency_id'::text, true), ''::text))::uuid) AND (m.status = 'active'::text))))`),
    withCheck: 'false',
  },
} as const satisfies Record<string, KnownPolicy>;

interface RelationRow {
  oid: string;
  relname: string;
  relkind: string;
  rls: boolean;
  forced: boolean;
  has_agency_id: boolean;
  app_privilege: boolean;
  system_privilege: boolean;
  public_privileges: string[];
}

interface PolicyRow {
  relname: string;
  polname: string;
  polcmd: string;
  permissive: boolean;
  to_public: boolean;
  applies_to_app: boolean;
  roles: string[];
  using_expr: string | null;
  check_expr: string | null;
}

const RELKIND_NAMES: Record<string, string> = {
  r: 'table',
  p: 'partitioned table',
  v: 'view',
  m: 'materialized view',
  f: 'foreign table',
  S: 'sequence',
};

const NOT_EXTENSION_OWNED = (oidExpr: string, classExpr: string): string =>
  `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = ${oidExpr} AND d.classid = '${classExpr}'::regclass AND d.deptype = 'e')`;

/**
 * Names of the relations in schema public that tt_app or tt_system can touch in any way. Exposed so a
 * test can assert the audit really covers the tables it should.
 */
export async function listExposedRelations(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{ relname: string }>(`
    SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
       AND ${NOT_EXTENSION_OWNED('c.oid', 'pg_class')}
       AND (has_table_privilege('tt_app', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
            OR has_any_column_privilege('tt_app', c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
            OR has_table_privilege('tt_system', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
            OR has_any_column_privilege('tt_system', c.oid, 'SELECT, INSERT, UPDATE, REFERENCES'))
     ORDER BY c.relname`);
  return rows.map((r) => r.relname);
}

export async function findRlsProblems(
  client: pg.Client,
  options: RlsCheckOptions = {},
): Promise<RlsProblem[]> {
  const globals = options.globalTables ?? INTENTIONALLY_GLOBAL_TABLES;
  const problems = new Map<string, string[]>();
  const add = (object: string, message: string): void => {
    problems.set(object, [...(problems.get(object) ?? []), message]);
  };

  const relations = await client.query<RelationRow>(`
    SELECT c.oid::text, c.relname, c.relkind::text, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
           EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'agency_id'
                     AND a.attnum > 0 AND NOT a.attisdropped) AS has_agency_id,
           (has_table_privilege('tt_app', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
            OR has_any_column_privilege('tt_app', c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')) AS app_privilege,
           (has_table_privilege('tt_system', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
            OR has_any_column_privilege('tt_system', c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')) AS system_privilege,
           ARRAY (
             SELECT DISTINCT x.privilege_type FROM (
               SELECT (aclexplode(coalesce(c.relacl, acldefault((CASE c.relkind WHEN 'S' THEN 's' ELSE 'r' END)::"char", c.relowner)))).*
             ) x WHERE x.grantee = 0
             UNION
             SELECT DISTINCT y.privilege_type || ' (column ' || y.attname || ')' FROM (
               SELECT a.attname, (aclexplode(a.attacl)).* FROM pg_attribute a
                WHERE a.attrelid = c.oid AND a.attacl IS NOT NULL AND NOT a.attisdropped
             ) y WHERE y.grantee = 0
           ) AS public_privileges
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
       AND ${NOT_EXTENSION_OWNED('c.oid', 'pg_class')}
     ORDER BY c.relname`);

  const policies = await client.query<PolicyRow>(`
    SELECT c.relname, p.polname, p.polcmd::text, p.polpermissive AS permissive,
           (p.polroles = '{0}'::oid[]) AS to_public,
           (p.polroles = '{0}'::oid[]
            OR EXISTS (SELECT 1 FROM pg_roles r WHERE r.oid = ANY (p.polroles) AND pg_has_role('tt_app', r.oid, 'MEMBER'))) AS applies_to_app,
           ARRAY (SELECT r.rolname::text FROM pg_roles r WHERE r.oid = ANY (p.polroles) ORDER BY 1) AS roles,
           pg_get_expr(p.polqual, p.polrelid) AS using_expr,
           pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr
      FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
     ORDER BY c.relname, p.polname`);
  const policiesByTable = new Map<string, PolicyRow[]>();
  for (const p of policies.rows) {
    policiesByTable.set(p.relname, [...(policiesByTable.get(p.relname) ?? []), p]);
  }

  for (const rel of relations.rows) {
    const kind = RELKIND_NAMES[rel.relkind] ?? rel.relkind;
    const object = `${kind} ${rel.relname}`;
    for (const privilege of rel.public_privileges) add(object, `PUBLIC holds ${privilege}`);
    if (rel.relkind === 'S') continue;

    const tablePolicies = policiesByTable.get(rel.relname) ?? [];
    for (const p of tablePolicies) {
      if (p.permissive && p.to_public)
        add(object, `permissive policy "${p.polname}" is granted to PUBLIC`);
    }
    if (!rel.app_privilege && !rel.system_privilege) continue;

    const isGlobal = Object.hasOwn(globals, rel.relname);
    if (rel.relkind !== 'r' && rel.relkind !== 'p') {
      if (!isGlobal) {
        add(
          object,
          "is exposed to tt_app or tt_system, but views and foreign tables run with their owner's rights and bypass row-level security",
        );
      }
      continue;
    }
    if (rel.system_privilege && !isGlobal) {
      add(
        object,
        'tt_system holds a privilege on it; tt_system may work only through definer functions',
      );
    }
    if (isGlobal) continue;
    if (!rel.rls) add(object, 'row level security is not enabled');
    if (!rel.forced) add(object, 'row level security is not forced');

    const expected: KnownPolicy | undefined =
      rel.relname === 'agencies'
        ? KNOWN_POLICIES.agencies
        : rel.relname === 'users'
          ? KNOWN_POLICIES.users
          : rel.has_agency_id
            ? KNOWN_POLICIES.agencyKeyed
            : undefined;
    const applying = tablePolicies.filter((p) => p.applies_to_app);
    if (!expected) {
      add(
        object,
        'has no agency_id column and no known tenant policy; give it tenant columns and a policy, or list it in INTENTIONALLY_GLOBAL_TABLES with a reason',
      );
      continue;
    }
    if (applying.length === 0) add(object, 'no policy applies to tt_app');
    for (const p of applying) {
      const label = `policy "${p.polname}"`;
      if (p.roles.length !== 1 || p.roles[0] !== 'tt_app') {
        add(
          object,
          `${label} must be granted to tt_app alone (is: ${p.to_public ? 'PUBLIC' : p.roles.join(', ')})`,
        );
      }
      if (!p.permissive)
        add(object, `${label} is restrictive, not the expected permissive tenant policy`);
      if (p.polcmd !== '*') add(object, `${label} is not FOR ALL`);
      if (normaliseExpression(p.using_expr) !== expected.using) {
        add(
          object,
          `${label} USING is not the expected tenant predicate: ${p.using_expr ?? '(none)'}`,
        );
      }
      if (normaliseExpression(p.check_expr) !== expected.withCheck) {
        add(
          object,
          `${label} WITH CHECK is not the expected tenant predicate: ${p.check_expr ?? '(none)'}`,
        );
      }
    }
  }

  const functions = await client.query<{ signature: string }>(`
    SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS signature
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND ${NOT_EXTENSION_OWNED('p.oid', 'pg_proc')}
       AND EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f'::"char", p.proowner))) a
                    WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')
     ORDER BY 1`);
  for (const f of functions.rows) add(`function ${f.signature}`, 'PUBLIC holds EXECUTE');

  return [...problems.entries()].map(([object, list]) => ({ object, problems: list }));
}
