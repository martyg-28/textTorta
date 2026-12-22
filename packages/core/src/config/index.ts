import { parse as parseConnectionString } from 'pg-connection-string';
import { z } from 'zod';
import type { ConfigRule } from '../logger/fields';

export const TT_ENVS = ['development', 'test', 'production'] as const;
export type TtEnv = (typeof TT_ENVS)[number];

/**
 * True for a host name that can only mean this machine: `localhost`, an address in 127.0.0.0/8 or `::1`.
 * `hostname` is the already normalised `URL.hostname` (the URL parser turns 127.1, 2130706433 and 0x7f.1 into
 * 127.0.0.1, and writes IPv6 in brackets). Anything else is refused, including `localhost.` and look-alikes
 * such as `127.0.0.1.example.com`, because a name that merely resolves to loopback in one place can resolve
 * elsewhere in another.
 */
export function isLoopbackHost(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]') return true;
  const parts = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  return parts !== null && parts.slice(1).every((octet) => Number(octet) <= 255);
}

/** A postgres:// URL that names a host and a database. */
const postgresUrl = z
  .string()
  .min(1)
  .refine(
    (value) => {
      if (!/^postgres(ql)?:\/\//.test(value)) return false;
      try {
        const url = new URL(value);
        return url.hostname !== '' && decodeURIComponent(url.pathname.slice(1)) !== '';
      } catch {
        return false;
      }
    },
    {
      message: 'must be a postgres:// URL with a host and a database name',
      params: { rule: 'postgres_url' satisfies ConfigRule },
    },
  );

/** The (decoded) user name in a postgres:// URL, or '' when there is none. */
export function databaseUserOf(url: string): string {
  try {
    return decodeURIComponent(new URL(url).username);
  } catch {
    return '';
  }
}

/**
 * The only query parameters a runtime connection string may carry. node-postgres forwards unknown
 * parameters to the server as startup settings, so a deny-list cannot be right: `?options=-c
 * app.agency_id=<uuid>` would give every raw query a default tenant, `?user=` would change who connects,
 * `?host=` where it goes. Everything not listed here is refused.
 */
export const ALLOWED_RUNTIME_URL_PARAMS = [
  'sslmode',
  'sslrootcert',
  'application_name',
  'connect_timeout',
] as const;

/**
 * Reasons a runtime connection string is unacceptable, without echoing any part of it: an empty user
 * name (the client library would then fall back to the operating-system user or PGUSER) or a query
 * parameter outside ALLOWED_RUNTIME_URL_PARAMS. Empty when it is fine. Which database user the URL
 * finally logs in as, and whether any session state was preset, is judged by the database itself when
 * the pool is created.
 */
export function runtimeUrlProblems(url: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return ['is not a URL'];
  }
  const problems: string[] = [];
  if (databaseUserOf(url) === '') problems.push('must name a database user');
  const unknown = new Set<string>();
  for (const key of parsed.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (!(ALLOWED_RUNTIME_URL_PARAMS as readonly string[]).includes(lower)) unknown.add(lower);
  }
  if (unknown.size > 0) {
    problems.push(
      `must not use the query parameter(s) ${[...unknown].sort().join(', ')} (allowed: ${ALLOWED_RUNTIME_URL_PARAMS.join(', ')})`,
    );
  }
  return problems;
}

/** The rule behind a message of runtimeUrlProblems or tlsProblem. */
function urlRule(message: string): ConfigRule {
  if (message === TLS_MESSAGE) return 'sslmode';
  if (message.startsWith('must name a database user')) return 'url_user';
  if (message.startsWith('must not use the query parameter')) return 'url_params';
  if (message.startsWith('must not contain white space')) return 'url_characters';
  return 'not_url';
}

/** Report `message` against `path` (or the value being refined) with its rule. */
function addProblem(ctx: z.RefinementCtx, path: string[], message: string, rule: ConfigRule): void {
  ctx.addIssue({ code: 'custom', path, message, params: { rule } });
}

/** The only `sslmode` production accepts: encrypted, certificate chain AND host name verified. */
export const VERIFYING_SSL_MODES = ['verify-full'] as const;

const TLS_MESSAGE =
  'must carry exactly one sslmode=verify-full parameter when TT_ENV=production (the database connection must be encrypted and the server certificate and host name verified)';

// White space and control characters: the client library re-encodes a URL that holds a space, and in doing so
// reads a parameter name such as `ssl<TAB>mode` differently from the WHATWG URL parser (which drops the tab).
// A URL with either is refused outright instead of being interpreted twice.
// eslint-disable-next-line no-control-regex
const UNSAFE_URL_CHARACTERS = /[\s\u0000-\u001f\u007f-\u009f]/;

/**
 * Why a connection string is unacceptable for production (TT_ENV=production), or null. It must hold no white
 * space or control character, carry exactly one `sslmode` parameter written in lower case with the value
 * `verify-full`, and the connection settings the client library (`pg`, through `pg-connection-string`, the very
 * parser it uses) derives from it must really turn TLS on with certificate verification (an `ssl` object whose
 * `rejectUnauthorized` is not `false`). Never echoes any part of the URL.
 */
export function tlsProblem(url: string): string | null {
  if (UNSAFE_URL_CHARACTERS.test(url)) {
    return 'must not contain white space or control characters (percent-encode them)';
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null; // reported by the URL rules
  }
  const modes = parsed.searchParams.getAll('sslmode');
  if (
    modes.length !== 1 ||
    !(VERIFYING_SSL_MODES as readonly string[]).includes(modes[0] as string)
  ) {
    return TLS_MESSAGE;
  }
  // The client's own reading. Certificate and key files are not read here (they say nothing about whether TLS is
  // on), so their parameters are left out of the copy that is parsed.
  const copy = new URL(parsed);
  for (const name of ['sslcert', 'sslkey', 'sslrootcert']) copy.searchParams.delete(name);
  try {
    const config = parseConnectionString(copy.toString());
    const ssl: unknown = config.ssl;
    const verifying =
      typeof ssl === 'object' &&
      ssl !== null &&
      (ssl as { rejectUnauthorized?: unknown }).rejectUnauthorized !== false;
    return verifying && config.sslmode === 'verify-full' ? null : TLS_MESSAGE;
  } catch {
    return TLS_MESSAGE;
  }
}

/**
 * With TT_ENV=production every database URL a process uses (owner, admin, provisioning) must meet the same TLS
 * rule as the runtime URLs: a migration or provisioning run sends the owner credentials and the schema.
 */
function requireTlsInProduction(
  env: { TT_ENV?: string | undefined } & Record<string, string | undefined>,
  ctx: z.RefinementCtx,
  names: readonly string[],
): void {
  if (env.TT_ENV === 'production') {
    for (const name of names) {
      const problem = tlsProblem(env[name] as string);
      if (problem !== null) addProblem(ctx, [name], problem, urlRule(problem));
    }
    return;
  }
  // The command line tools run from a shell, where TT_ENV is easy to forget. With TT_ENV unset (or not one of
  // development, test, production) a database that is not on this machine must meet the production TLS rule, or
  // the operator must say that this is not production by setting TT_ENV=development or TT_ENV=test explicitly.
  if ((TT_ENVS as readonly (string | undefined)[]).includes(env.TT_ENV)) return;
  for (const name of names) {
    const value = env[name] as string;
    let host: string;
    try {
      host = new URL(value).hostname;
    } catch {
      continue; // reported by the URL rules
    }
    if (isLoopbackHost(host) || tlsProblem(value) === null) continue;
    addProblem(
      ctx,
      [name],
      'names a database host that is not this machine while TT_ENV is not set: set TT_ENV=development or TT_ENV=test explicitly, or use a URL with sslmode=verify-full (TT_ENV=production)',
      'tt_env_unset',
    );
  }
}

/**
 * The numeric environment variables. They accept plain decimal digits only (no sign, spaces, exponent, hex or
 * fraction: `Number(' 7 ')`, `Number('1e1')` and `Number('0x10')` would all be quietly accepted by a coercion),
 * and when one is set to an empty or whitespace-only value that is an error, not a request for the default.
 */
export const NUMERIC_ENV_VARS = [
  'DB_CONNECTION_TIMEOUT_MS',
  'DB_POOL_MAX',
  'DB_POOL_MAX_SYSTEM',
] as const;

function decimalInt(min: number, max: number, fallback: number) {
  return z
    .string()
    .regex(/^[0-9]+$/, 'must be a plain decimal integer (digits only)')
    .transform(Number)
    .pipe(z.number().int().min(min).max(max))
    .default(fallback);
}

const runtimePostgresUrl = postgresUrl.superRefine((value, ctx) => {
  for (const message of runtimeUrlProblems(value)) addProblem(ctx, [], message, urlRule(message));
});

/**
 * Variables every runtime process (web, worker) needs. No defaults for secrets.
 * DATABASE_URL is the `tt_app` login (tenant-scoped work); DATABASE_URL_SYSTEM is the `tt_system`
 * login (enumerated cross-tenant functions only). Whether those logins really are unprivileged members
 * of exactly their group role is not decided by their names but by the database, when each pool is
 * created (see createDatabase), in every environment.
 */
export const runtimeConfigSchema = z
  .object({
    TT_ENV: z.enum(TT_ENVS),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    DATABASE_URL: runtimePostgresUrl,
    DATABASE_URL_SYSTEM: runtimePostgresUrl,
    /** How long a request waits for a pooled database connection before failing with a retryable 503. */
    DB_CONNECTION_TIMEOUT_MS: decimalInt(100, 120_000, 5_000),
    /** Largest number of connections in the `tt_app` pool (tenant work). Per process. */
    DB_POOL_MAX: decimalInt(1, 200, 10),
    /** Largest number of connections in the `tt_system` pool (sign-in, sessions, invites). Per process. */
    DB_POOL_MAX_SYSTEM: decimalInt(1, 200, 10),
    /** How long one contact search may run in the database before it is cancelled and answered 503 (not the 30 s of other work). */
    SEARCH_STATEMENT_TIMEOUT_MS: decimalInt(1, 30_000, 2_000),
  })
  .superRefine((env, ctx) => {
    // Plain-text database connections are for development and tests only: in production the credentials and
    // every tenant's data would cross the network in clear.
    if (env.TT_ENV !== 'production') return;
    for (const name of ['DATABASE_URL', 'DATABASE_URL_SYSTEM'] as const) {
      const problem = tlsProblem(env[name]);
      if (problem !== null) addProblem(ctx, [name], problem, urlRule(problem));
    }
  });
export type RuntimeConfig = z.infer<typeof runtimeConfigSchema>;

/** Variables for the migration CLI: the owner connection to the application database. */
export const ownerConfigSchema = z
  .object({
    TT_ENV: z.string().optional(),
    DATABASE_URL_OWNER: postgresUrl,
  })
  .superRefine((env, ctx) => requireTlsInProduction(env, ctx, ['DATABASE_URL_OWNER']));
export type OwnerConfig = z.infer<typeof ownerConfigSchema>;

/**
 * Variables for creating and dropping databases: the test helper and `npm run db:create`.
 * Points at a maintenance database such as /postgres on a role with CREATEDB.
 */
export const adminConfigSchema = z
  .object({
    TT_ENV: z.string().optional(),
    DATABASE_URL_ADMIN: postgresUrl,
  })
  .superRefine((env, ctx) => requireTlsInProduction(env, ctx, ['DATABASE_URL_ADMIN']));
export type AdminConfig = z.infer<typeof adminConfigSchema>;

/**
 * Variables for `npm run db:provision-logins`: an admin or owner connection (needs CREATEROLE) plus the
 * two runtime URLs, whose user names and passwords define the login roles to create or update.
 */
export const provisionConfigSchema = z
  .object({
    TT_ENV: z.string().optional(),
    DATABASE_URL_ADMIN: postgresUrl,
    DATABASE_URL: postgresUrl,
    DATABASE_URL_SYSTEM: postgresUrl,
  })
  .superRefine((env, ctx) =>
    requireTlsInProduction(env, ctx, ['DATABASE_URL_ADMIN', 'DATABASE_URL', 'DATABASE_URL_SYSTEM']),
  );
export type ProvisionConfig = z.infer<typeof provisionConfigSchema>;

export class ConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid environment configuration:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

export type Env = Readonly<Record<string, string | undefined>>;

/** The rule an issue broke: named by our own checks, else by the kind of zod check. */
function ruleOf(issue: z.core.$ZodIssue): ConfigRule | undefined {
  switch (issue.code) {
    case 'custom':
      return issue.params?.rule as ConfigRule | undefined;
    case 'invalid_type':
      return 'type';
    case 'invalid_value':
      return 'not_allowed';
    case 'invalid_format':
      return 'format';
    case 'too_small':
    case 'too_big':
      return 'out_of_range';
    default:
      return undefined;
  }
}

/**
 * Validate `env` against `schema`. Throws ConfigError listing every missing or invalid variable
 * by name. Offending values are never echoed, because they may be secrets.
 */
export function parseEnv<S extends z.ZodType>(schema: S, env: Env): z.output<S> {
  // Empty and whitespace-only strings count as unset so that `FOO=` in a .env file is reported as missing...
  // except for the numeric variables (NUMERIC_ENV_VARS): setting one to nothing is a mistake to refuse, not a
  // request for the default.
  const numeric: readonly string[] = NUMERIC_ENV_VARS;
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (value.trim() !== '' || numeric.includes(key)) cleaned[key] = value;
  }
  const result = schema.safeParse(cleaned);
  if (result.success) return result.data;
  const issues = result.error.issues.map((issue) => {
    const name = issue.path.length > 0 ? issue.path.join('.') : '(environment)';
    const missing = issue.path.length === 1 && !(String(issue.path[0]) in cleaned);
    if (missing) return `${name}: missing`;
    // The trailing [rule] is what the log keeps (configIssueCodes); the message is for a terminal.
    const rule = ruleOf(issue);
    return `${name}: invalid (${issue.message})${rule === undefined ? '' : ` [${rule}]`}`;
  });
  throw new ConfigError(issues);
}

export function loadRuntimeConfig(env: Env = process.env): RuntimeConfig {
  return parseEnv(runtimeConfigSchema, env);
}

export function loadOwnerConfig(env: Env = process.env): OwnerConfig {
  return parseEnv(ownerConfigSchema, env);
}

export function loadAdminConfig(env: Env = process.env): AdminConfig {
  return parseEnv(adminConfigSchema, env);
}

export function loadProvisionConfig(env: Env = process.env): ProvisionConfig {
  return parseEnv(provisionConfigSchema, env);
}
