/*
 * What a log line may contain. This file is deliberately free of Node and pino imports so the edge
 * runtime (apps/web/proxy.ts) can use it through `@texttorta/core/logging`.
 *
 * The rule is "log identifiers, counts, codes and enums, never content". A contact's phone number, email
 * address, name or a message body has no key here, so the type checker refuses it, the local ESLint rule
 * (tools/eslint) refuses it in the source text, and ./sanitize enforces it AT RUN TIME on every line: a key
 * that is not listed is dropped, a value that does not fit its key is replaced by "[dropped]", and the
 * message is scrubbed and cut. Casts, aliases and variables therefore cannot put content in a log line.
 */

import { canonical } from './canonical';

/** Every key a log call may carry. tools/eslint/log-fields.json must list exactly these (a test checks it). */
export const LOG_FIELD_KEYS = [
  'ts',
  'request_id',
  'agency_id',
  'user_id',
  'contact_id',
  'import_id',
  'job_id',
  'message_id',
  'provider_message_id',
  'live_sending_enabled',
  'claimed_count',
  'sent_count',
  'failed_count',
  'route',
  'method',
  'status',
  'duration_ms',
  'timeout_ms',
  'clock_skew_seconds',
  'warn_skew_seconds',
  'max_skew_seconds',
  'attempt',
  'queue',
  'count',
  'row_count',
  'applied_count',
  'login_count',
  'version',
  'migration',
  'signal',
  'tt_env',
  'issuer_host',
  'test_issuer_allowed',
  'auth_error',
  'issues',
  'phone_masked',
  'email_masked',
  'error_code',
  'error_kind',
  'error_name',
  'error_class',
  'failure_reason',
  'sqlstate',
  'dropped_fields',
] as const;

export type LogFieldKey = (typeof LOG_FIELD_KEYS)[number];

declare const maskedPhoneBrand: unique symbol;
declare const maskedEmailBrand: unique symbol;

/** A phone number reduced to its last four digits by `maskPhone`. Only this can be logged as a phone number. */
export type MaskedPhone = string & { readonly [maskedPhoneBrand]: true };
/** An email address reduced to its first character and domain by `maskEmail`. */
export type MaskedEmail = string & { readonly [maskedEmailBrand]: true };

export type RuntimeEnv = 'development' | 'test' | 'production';
export type ErrorKind = 'domain' | 'database' | 'validation' | 'config' | 'http' | 'unknown';

/** The environment variables a configuration problem may name. A test checks it against every config schema. */
export const CONFIG_VARIABLES = [
  '(environment)',
  'TT_ENV',
  'NODE_ENV',
  'LOG_LEVEL',
  'DATABASE_URL',
  'DATABASE_URL_SYSTEM',
  'DATABASE_URL_OWNER',
  'DATABASE_URL_ADMIN',
  'DB_CONNECTION_TIMEOUT_MS',
  'DB_POOL_MAX',
  'DB_POOL_MAX_SYSTEM',
  'SEARCH_STATEMENT_TIMEOUT_MS',
  'TT_ALLOW_TEST_ISSUER',
  'AUTH_ISSUER',
  'AUTH_ISSUER_CUSTOM_DOMAIN',
  'AUTH_CLIENT_ID',
  'AUTH_CLIENT_SECRET',
  'AUTH_REDIRECT_URI',
  'AUTH_LOGOUT_URL',
  'SESSION_SECRET',
  'SESSION_SECRET_PREVIOUS',
  'APP_BASE_URL',
  'MESSAGING_PROVIDER',
  'LIVE_SENDING_ENABLED',
  'TELNYX_API_KEY',
  'TELNYX_PUBLIC_KEY',
  'TELNYX_MESSAGING_PROFILE_ID',
] as const;
export type ConfigVariable = (typeof CONFIG_VARIABLES)[number];
/** Which rule an invalid variable broke: a fixed vocabulary, never a value or a message. */
export const CONFIG_RULES = [
  'type',
  'not_allowed',
  'format',
  'out_of_range',
  'not_url',
  'postgres_url',
  'url_user',
  'url_params',
  'url_characters',
  'sslmode',
  'tt_env_unset',
  'weak_secret',
  'must_differ',
  'https_required',
  'origin_only',
  'callback_mismatch',
  'no_credentials',
  'loopback_only',
  'loopback_issuer',
  'issuer_form',
  'issuer_not_allowed',
  'domain_form',
] as const;
export type ConfigRule = (typeof CONFIG_RULES)[number];

/** A configuration problem as logged: a variable name, "missing" or "invalid", and which rule. */
export type ConfigIssue =
  | `${ConfigVariable}: missing`
  | `${ConfigVariable}: invalid`
  | `${ConfigVariable}: invalid (${ConfigRule})`;
export const UNLOADABLE_CONFIG = 'configuration could not be loaded';

/** The fixed vocabulary of the `issues` field. */
export const CONFIG_ISSUES: readonly string[] = [
  UNLOADABLE_CONFIG,
  ...CONFIG_VARIABLES.flatMap((name) => [
    `${name}: missing`,
    `${name}: invalid`,
    ...CONFIG_RULES.map((rule) => `${name}: invalid (${rule})`),
  ]),
];

/**
 * Reduce the issue texts of a ConfigError ("NAME: missing", "NAME: invalid (message) [rule]") to the fixed
 * vocabulary; anything else becomes UNLOADABLE_CONFIG. The message is never logged; the rule only when it is
 * one of CONFIG_RULES.
 */
export function configIssueCodes(
  issues: readonly string[],
): (ConfigIssue | typeof UNLOADABLE_CONFIG)[] {
  const out: (ConfigIssue | typeof UNLOADABLE_CONFIG)[] = [];
  for (const issue of issues) {
    const m = /^(\S+): (missing|invalid)(?: \(|$)/.exec(issue);
    let text = m === null ? undefined : `${m[1] ?? ''}: ${m[2] ?? ''}`;
    const rule = / \[([a-z_]+)\]$/.exec(issue)?.[1];
    if (m?.[2] === 'invalid' && (CONFIG_RULES as readonly (string | undefined)[]).includes(rule)) {
      text = `${text ?? ''} (${rule ?? ''})`;
    }
    const code =
      text !== undefined && CONFIG_ISSUES.includes(text)
        ? (text as ConfigIssue)
        : UNLOADABLE_CONFIG;
    if (!out.includes(code)) out.push(code);
  }
  return out.length === 0 ? [UNLOADABLE_CONFIG] : out;
}

/**
 * The class of an error, from a fixed set: the kind of error (its type or its SQLSTATE class), never any text
 * derived from its message. Anything unrecognised is `unknown`.
 */
export const ERROR_CLASSES = [
  'domain',
  'validation',
  'config',
  'http',
  'auth',
  'database_connection',
  'database_data',
  'database_integrity',
  'database_permission',
  'database_syntax',
  'database_serialization',
  'database_resource',
  'database_other',
  'network',
  'timeout',
  'type_error',
  'range_error',
  'syntax_error',
  'abort',
  'filesystem',
  'non_error',
  'unknown',
] as const;
export type ErrorClass = (typeof ERROR_CLASSES)[number];

/** Why a migration run or login provisioning failed: the fixed vocabulary of `failure_reason`. */
export const FAILURE_REASONS = [
  // MigrationError
  'invalid_filename',
  'duplicate_version',
  'checksum_mismatch',
  'renamed',
  'missing',
  'out_of_order',
  'lock_timeout',
  'apply_failed',
  // ProvisionError
  'missing_credentials',
  'reserved_name',
  'same_role',
  'group_missing',
  'unsafe_existing_role',
] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];

interface LogFieldTypes {
  ts: string;
  request_id: string;
  agency_id: string;
  user_id: string;
  contact_id: string;
  import_id: string;
  job_id: string;
  message_id: string;
  /** The provider's id of a message (a UUID, or `sandbox-<uuid>`): an identifier, never a number or text. */
  provider_message_id: string;
  live_sending_enabled: boolean;
  claimed_count: number;
  sent_count: number;
  failed_count: number;
  /** The route template (`/api/agencies/:agencyId/contacts`), never the real path. */
  route: string;
  /** One of GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS (checked at run time). */
  method: string;
  status: number;
  duration_ms: number;
  timeout_ms: number;
  /** Database clock minus this server's clock, in seconds (readiness). */
  clock_skew_seconds: number;
  warn_skew_seconds: number;
  max_skew_seconds: number;
  attempt: number;
  queue: string;
  count: number;
  row_count: number;
  applied_count: number;
  login_count: number;
  version: number;
  /** A migration file name: a fixed identifier in the repository. */
  migration: string;
  signal: 'SIGTERM' | 'SIGINT' | 'SIGHUP';
  tt_env: RuntimeEnv;
  issuer_host: string;
  test_issuer_allowed: boolean;
  auth_error: string;
  /** Configuration problems: only the fixed vocabulary of CONFIG_ISSUES (see configIssueCodes). */
  issues: readonly (ConfigIssue | typeof UNLOADABLE_CONFIG)[];
  phone_masked: MaskedPhone;
  email_masked: MaskedEmail;
  error_code: string;
  error_kind: ErrorKind;
  error_name: string;
  /** One of ERROR_CLASSES; never derived from the error's message. */
  error_class: ErrorClass;
  failure_reason: FailureReason;
  /** The SQLSTATE of the database error that caused the failure. */
  sqlstate: string;
  /** How many keys or values the run-time sanitiser dropped from this call (added by it, not by callers). */
  dropped_fields: number;
}

/** The fields of a log call: only the listed keys, each with its own narrow type. */
export type LogFields = { [K in LogFieldKey]?: LogFieldTypes[K] | undefined };

/** The message of a log call must be a literal: a `string`-typed value (built at run time) is a type error. */
export type LiteralMessage<S extends string> = string extends S ? never : S;

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

/** Last four digits only: `+14155550123` becomes `***0123`. */
export function maskPhone(value: string): MaskedPhone {
  // Canonical first: full-width, other-script and zero-width padded digits count as the digits they are.
  value = canonical(value);
  if (/^\*{3}\d{4}$/.test(value)) return value as MaskedPhone; // already masked: stay idempotent
  const digits = value.replace(/\D/g, '');
  return (digits.length <= 4 ? '***' : `***${digits.slice(-4)}`) as MaskedPhone;
}

/** First character of the local part and the whole domain: `ada@example.com` becomes `a***@example.com`. */
export function maskEmail(value: string): MaskedEmail {
  const at = value.lastIndexOf('@');
  if (at < 1) return '***' as MaskedEmail;
  return `${value.slice(0, 1)}***${value.slice(at)}` as MaskedEmail;
}

const NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const CODE_RE = /^[A-Za-z0-9_.-]{1,40}$/;
const SQLSTATE_RE = /^[0-9A-Z]{5}$/;
const MIGRATION_FILE_RE = /^[0-9]{4}_[a-z0-9_]{1,55}\.sql$/;

function errorKind(error: Error, code: string | undefined): ErrorKind {
  if (error.name === 'DomainError') return 'domain';
  if (error.name === 'ZodError') return 'validation';
  if (error.name === 'ConfigError') return 'config';
  if (error.name === 'HttpError') return 'http';
  if (code !== undefined && /^[0-9A-Z]{5}$/.test(code)) return 'database';
  return 'unknown';
}

const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);
const FILE_CODES = new Set(['ENOENT', 'EACCES', 'EEXIST', 'EISDIR', 'ENOTDIR', 'EMFILE', 'EPERM']);

/** The class of an error from its type and code only (see ERROR_CLASSES). */
export function errorClassOf(error: unknown): ErrorClass {
  if (!(error instanceof Error)) return 'non_error';
  const raw: unknown = (error as { code?: unknown }).code;
  const code = typeof raw === 'string' ? raw : undefined;
  switch (error.name) {
    case 'DomainError':
    case 'RetryableError':
      return 'domain';
    case 'ZodError':
      return 'validation';
    case 'ConfigError':
      return 'config';
    case 'HttpError':
      return 'http';
    case 'AuthError':
      return 'auth';
    case 'TypeError':
      return 'type_error';
    case 'RangeError':
      return 'range_error';
    case 'SyntaxError':
      return 'syntax_error';
    case 'AbortError':
      return 'abort';
    case 'TimeoutError':
      return 'timeout';
    default:
  }
  if (code !== undefined) {
    if (NETWORK_CODES.has(code)) return 'network';
    if (code === 'ETIMEDOUT') return 'timeout';
    if (FILE_CODES.has(code)) return 'filesystem';
    if (/^[0-9A-Z]{5}$/.test(code)) {
      const sqlstateClass = code.slice(0, 2);
      if (sqlstateClass === '08') return 'database_connection';
      if (sqlstateClass === '22') return 'database_data';
      if (sqlstateClass === '23') return 'database_integrity';
      if (sqlstateClass === '28' || code === '42501') return 'database_permission';
      if (sqlstateClass === '40') return 'database_serialization';
      if (sqlstateClass === '42') return 'database_syntax';
      if (sqlstateClass === '53' || sqlstateClass === '54' || sqlstateClass === '57') {
        return 'database_resource';
      }
      return 'database_other';
    }
  }
  return 'unknown';
}

/**
 * The loggable description of a thrown value: its type name, kind, a stable code if it has one (a DomainError
 * code or a PostgreSQL SQLSTATE) and its class from a fixed set. Nothing here is derived from the message or
 * the stack, in any environment.
 */
export function errorFields(error: unknown): LogFields {
  if (!(error instanceof Error)) {
    return { error_name: 'NonError', error_kind: 'unknown', error_class: 'non_error' };
  }
  const raw: unknown = (error as { code?: unknown }).code;
  const code = typeof raw === 'string' && CODE_RE.test(raw) ? raw : undefined;
  const fields: LogFields = {
    error_name: NAME_RE.test(error.name) ? error.name : 'Error',
    error_kind: errorKind(error, code),
    error_class: errorClassOf(error),
  };
  if (code !== undefined) fields.error_code = code;
  if (error.name === 'MigrationError' || error.name === 'ProvisionError') {
    const { reason, migration, sqlstate } = error as {
      reason?: unknown;
      migration?: unknown;
      sqlstate?: unknown;
    };
    if ((FAILURE_REASONS as readonly unknown[]).includes(reason)) {
      fields.failure_reason = reason as FailureReason;
    }
    // A file name of the repository, if it has the shape of one: anything else is not logged.
    if (typeof migration === 'string' && MIGRATION_FILE_RE.test(migration)) {
      fields.migration = migration;
    }
    if (typeof sqlstate === 'string' && SQLSTATE_RE.test(sqlstate)) fields.sqlstate = sqlstate;
  }
  return fields;
}
