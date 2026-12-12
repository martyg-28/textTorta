import { z } from 'zod';

export const TT_ENVS = ['development', 'test', 'production'] as const;
export type TtEnv = (typeof TT_ENVS)[number];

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
    { message: 'must be a postgres:// URL with a host and a database name' },
  );

/** Database users a runtime process must never connect as: the migration owner and the superuser. */
export const FORBIDDEN_RUNTIME_DB_USERS = ['tt_owner', 'postgres'] as const;

/** The (decoded) user name in a postgres:// URL, or '' when there is none. */
export function databaseUserOf(url: string): string {
  try {
    return decodeURIComponent(new URL(url).username);
  } catch {
    return '';
  }
}

/**
 * Variables every runtime process (web, worker) needs. No defaults for secrets.
 * DATABASE_URL is the `tt_app` login (tenant-scoped work); DATABASE_URL_SYSTEM is the `tt_system`
 * login (enumerated cross-tenant functions only). In production neither may connect as the
 * migration owner or the superuser.
 */
export const runtimeConfigSchema = z
  .object({
    TT_ENV: z.enum(TT_ENVS),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    DATABASE_URL: postgresUrl,
    DATABASE_URL_SYSTEM: postgresUrl,
  })
  .superRefine((value, ctx) => {
    if (value.TT_ENV !== 'production') return;
    for (const key of ['DATABASE_URL', 'DATABASE_URL_SYSTEM'] as const) {
      const user = databaseUserOf(value[key]).toLowerCase();
      if ((FORBIDDEN_RUNTIME_DB_USERS as readonly string[]).includes(user)) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'must not connect as the migration owner or a superuser in production',
        });
      }
    }
  });
export type RuntimeConfig = z.infer<typeof runtimeConfigSchema>;

/** Variables for the migration CLI: the owner connection to the application database. */
export const ownerConfigSchema = z.object({
  DATABASE_URL_OWNER: postgresUrl,
});
export type OwnerConfig = z.infer<typeof ownerConfigSchema>;

/**
 * Variables for creating and dropping databases: the test helper and `npm run db:create`.
 * Points at a maintenance database such as /postgres on a role with CREATEDB.
 */
export const adminConfigSchema = z.object({
  DATABASE_URL_ADMIN: postgresUrl,
});
export type AdminConfig = z.infer<typeof adminConfigSchema>;

/**
 * Variables for `npm run db:provision-logins`: an admin or owner connection (needs CREATEROLE) plus the
 * two runtime URLs, whose user names and passwords define the login roles to create or update.
 */
export const provisionConfigSchema = z.object({
  DATABASE_URL_ADMIN: postgresUrl,
  DATABASE_URL: postgresUrl,
  DATABASE_URL_SYSTEM: postgresUrl,
});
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

/**
 * Validate `env` against `schema`. Throws ConfigError listing every missing or invalid variable
 * by name. Offending values are never echoed, because they may be secrets.
 */
export function parseEnv<S extends z.ZodType>(schema: S, env: Env): z.output<S> {
  // Empty strings count as unset so that `FOO=` in a .env file is reported as missing.
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && value !== '') cleaned[key] = value;
  }
  const result = schema.safeParse(cleaned);
  if (result.success) return result.data;
  const issues = result.error.issues.map((issue) => {
    const name = issue.path.length > 0 ? issue.path.join('.') : '(environment)';
    const missing = issue.path.length === 1 && !(String(issue.path[0]) in cleaned);
    return missing ? `${name}: missing` : `${name}: invalid (${issue.message})`;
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
