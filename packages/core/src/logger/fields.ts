/*
 * What a log line may contain. This file is deliberately free of Node and pino imports so the edge
 * runtime (apps/web/proxy.ts) can use it through `@texttorta/core/logging`.
 *
 * The rule is "log identifiers, counts, codes and enums, never content". A contact's phone number, email
 * address, name or a message body has no key here, so the type checker refuses it, and the local ESLint
 * rule (tools/eslint) refuses it in the source text. The scrubber in ./redact is only the last line of
 * defence behind both.
 */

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
  'route',
  'method',
  'status',
  'duration_ms',
  'timeout_ms',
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
  'error_message',
  'error_stack',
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

interface LogFieldTypes {
  ts: string;
  request_id: string;
  agency_id: string;
  user_id: string;
  contact_id: string;
  import_id: string;
  job_id: string;
  message_id: string;
  /** The route template (`/api/agencies/:agencyId/contacts`), never the real path. */
  route: string;
  method: string;
  status: number;
  duration_ms: number;
  timeout_ms: number;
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
  /** Configuration problems: fixed texts that name variables, never their values. */
  issues: readonly string[];
  phone_masked: MaskedPhone;
  email_masked: MaskedEmail;
  error_code: string;
  error_kind: ErrorKind;
  error_name: string;
  error_class: string;
  /** Only present when TT_ENV is development or test (see `errorFields`). */
  error_message: string;
  error_stack: string;
}

/** The fields of a log call: only the listed keys, each with its own narrow type. */
export type LogFields = { [K in LogFieldKey]?: LogFieldTypes[K] | undefined };

/** The message of a log call must be a literal: a `string`-typed value (built at run time) is a type error. */
export type LiteralMessage<S extends string> = string extends S ? never : S;

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

/** Last four digits only: `+14155550123` becomes `***0123`. */
export function maskPhone(value: string): MaskedPhone {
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

/**
 * The leading words of an error message, letters and single spaces only, cut at the first digit, colon, quote
 * or other punctuation. "duplicate key value violates unique constraint "x": Key (phone)=(+1...)" becomes
 * "duplicate key value violates unique constraint". It is a class of message, not the message: data usually
 * follows the first quote or colon, but this is a heuristic, not a proof.
 */
export function messageClass(message: string): string {
  const head = message.split(/[^A-Za-z ]/, 1)[0] ?? '';
  return head.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 60);
}

function errorKind(error: Error, code: string | undefined): ErrorKind {
  if (error.name === 'DomainError') return 'domain';
  if (error.name === 'ZodError') return 'validation';
  if (error.name === 'ConfigError') return 'config';
  if (error.name === 'HttpError') return 'http';
  if (code !== undefined && /^[0-9A-Z]{5}$/.test(code)) return 'database';
  return 'unknown';
}

/**
 * The loggable description of a thrown value: its class name, a stable code if it has one (a DomainError
 * code or a PostgreSQL SQLSTATE) and the class of its message. The raw message and stack, which can hold
 * SQL, ids or a phone number, are included only when TT_ENV is `development` or `test`.
 */
export function errorFields(error: unknown): LogFields {
  return errorFieldsFor(error, readEnv());
}

/** `errorFields` for an explicit TT_ENV value (tests, and call sites that must never include the message). */
export function errorFieldsFor(error: unknown, env: string | undefined): LogFields {
  if (!(error instanceof Error)) {
    return { error_name: 'NonError', error_kind: 'unknown' };
  }
  const raw: unknown = (error as { code?: unknown }).code;
  const code = typeof raw === 'string' && CODE_RE.test(raw) ? raw : undefined;
  const fields: LogFields = {
    error_name: NAME_RE.test(error.name) ? error.name : 'Error',
    error_kind: errorKind(error, code),
    error_class: messageClass(error.message),
  };
  if (code !== undefined) fields.error_code = code;
  if (env === 'development' || env === 'test') {
    fields.error_message = error.message;
    if (error.stack !== undefined) fields.error_stack = error.stack;
  }
  return fields;
}

function readEnv(): string | undefined {
  return typeof process === 'undefined' ? undefined : process.env.TT_ENV;
}

/** One JSON line on the console, for code that cannot use the pino logger (the edge proxy, start-up checks). */
export function logLine<S extends string>(
  level: LogLevel,
  message: LiteralMessage<S>,
  fields: LogFields = {},
): void {
  const line = JSON.stringify({ level, msg: message, ...fields });
  if (level === 'error' || level === 'fatal') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.info(line);
}
