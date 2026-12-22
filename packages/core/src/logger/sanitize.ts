/*
 * The run-time half of log safety. Everything that reaches a log line (logger.* calls, child bindings,
 * logLine and logError) passes through here, whatever the caller's types or lint status were:
 *
 *   - a key that is not in LOG_FIELD_KEYS is DROPPED (its name is never logged);
 *   - a value that does not fit its key is replaced by the literal "[dropped]";
 *   - `dropped_fields` counts both, so a dropped value is visible without revealing it;
 *   - the message is scrubbed of phone numbers and control characters and capped at MAX_MESSAGE_LENGTH
 *     characters; one that still contains an `@` or a run of 7 or more digits is replaced WHOLE by the fixed
 *     marker MESSAGE_REDACTED (and counted in `dropped_fields`), never cut, so no local part or number
 *     fragment survives.
 *
 * It is a guarantee about SHAPE, not about content: a key gets only a value of its own pattern and of bounded
 * length, and a message is bounded and free of `@` and long digit runs. It does NOT make arbitrary text safe.
 * The ID-typed keys (`request_id`, `agency_id`, `contact_id`, `migration`, `queue`, `error_code`, ...), `route`,
 * `error_name`, `issuer_host` and the message can still carry a short piece of free text (a name, a word of
 * a note) if a caller passes it: a well-formed token is accepted whatever it means, so a caller who puts a
 * 12-character alphanumeric secret under `request_id` is not detected. What prevents that is the lint rule
 * (tools/eslint: literal messages, typed and allowlisted fields) and code review, not this file. What this
 * file does guarantee is that no object, URL, phone number, email address or long digit run reaches a line
 * through any key, and that nothing outside the allowlist does. No Node or pino imports: the edge runtime
 * uses this file.
 */

import {
  CONFIG_ISSUES,
  FAILURE_REASONS,
  LOG_FIELD_KEYS,
  ERROR_CLASSES,
  type LogFieldKey,
  type LogFields,
} from './fields';
import { redactPhones } from './redact';

export const DROPPED = '[dropped]';
export const MAX_MESSAGE_LENGTH = 200;
/** What replaces a message that still holds an `@` or a run of 7 or more digits after scrubbing. */
export const MESSAGE_REDACTED = 'message_redacted';

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const LONG_DIGITS_RE = /[0-9]{7,}/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
/** A route template: path characters only (and `:param`), no query string, no phone-sized digit run. */
const ROUTE_RE = /^\/[A-Za-z0-9_\-/[\].:]{0,199}$/;
const HOST_RE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const MASKED_PHONE_RE = /^\*{3}[0-9]{0,4}$/;
const MASKED_EMAIL_RE = /^(?:\*{3}|[^\s@*]\*{3}@[A-Za-z0-9.-]{1,253})$/;

/** The sandbox provider's message ids: a fixed prefix and a UUID, whose hex may hold a long digit run. */
const SANDBOX_ID_PREFIX = 'sandbox-';

type Check = (value: unknown) => boolean;

/** A UUID, or a short token of letters, digits and `_.:-` that holds no run of 7 or more digits. */
const isId: Check = (v) =>
  typeof v === 'string' && (UUID_RE.test(v) || (ID_RE.test(v) && !LONG_DIGITS_RE.test(v)));
/** An id, including a sandbox provider's `sandbox-<uuid>` (a UUID alone is already an id). */
const isProviderMessageId: Check = (v) =>
  isId(v) ||
  (typeof v === 'string' &&
    v.startsWith(SANDBOX_ID_PREFIX) &&
    UUID_RE.test(v.slice(SANDBOX_ID_PREFIX.length)));
const isNumber =
  (max: number): Check =>
  (v) =>
    typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= max;
const oneOf =
  (values: readonly string[]): Check =>
  (v) =>
    typeof v === 'string' && values.includes(v);

/** Per key: what a value must be. Every LogFieldKey has an entry (a test checks it). */
const SPECS: Readonly<Record<LogFieldKey, Check>> = {
  ts: (v) => typeof v === 'string' && ISO_RE.test(v),
  request_id: isId,
  agency_id: isId,
  user_id: isId,
  contact_id: isId,
  import_id: isId,
  job_id: isId,
  message_id: isId,
  provider_message_id: isProviderMessageId,
  live_sending_enabled: (v) => typeof v === 'boolean',
  claimed_count: isNumber(999_999_999),
  sent_count: isNumber(999_999_999),
  failed_count: isNumber(999_999_999),
  route: (v) => typeof v === 'string' && ROUTE_RE.test(v) && !LONG_DIGITS_RE.test(v),
  method: oneOf(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']),
  status: isNumber(599),
  // A phone number is at least 10 digits, so a count, duration or version stays under 10^9.
  duration_ms: isNumber(999_999_999),
  timeout_ms: isNumber(999_999_999),
  clock_skew_seconds: isNumber(999_999_999),
  warn_skew_seconds: isNumber(999_999_999),
  max_skew_seconds: isNumber(999_999_999),
  attempt: isNumber(999_999_999),
  queue: isId,
  count: isNumber(999_999_999),
  row_count: isNumber(999_999_999),
  applied_count: isNumber(999_999_999),
  login_count: isNumber(999_999_999),
  version: isNumber(999_999_999),
  migration: isId,
  signal: oneOf(['SIGTERM', 'SIGINT', 'SIGHUP']),
  tt_env: oneOf(['development', 'test', 'production']),
  issuer_host: (v) => typeof v === 'string' && HOST_RE.test(v) && !LONG_DIGITS_RE.test(v),
  test_issuer_allowed: (v) => typeof v === 'boolean',
  auth_error: isId,
  issues: (v) => Array.isArray(v) && v.length <= 32 && v.every((x) => oneOf(CONFIG_ISSUES)(x)),
  phone_masked: (v) => typeof v === 'string' && MASKED_PHONE_RE.test(v),
  email_masked: (v) => typeof v === 'string' && MASKED_EMAIL_RE.test(v),
  error_code: isId,
  error_kind: oneOf(['domain', 'database', 'validation', 'config', 'http', 'unknown']),
  error_name: (v) => typeof v === 'string' && NAME_RE.test(v),
  error_class: oneOf(ERROR_CLASSES),
  failure_reason: oneOf(FAILURE_REASONS),
  sqlstate: (v) => typeof v === 'string' && /^[0-9A-Z]{5}$/.test(v),
  // Computed by sanitizeFields; a caller cannot set it.
  dropped_fields: () => false,
};

const KEYS: ReadonlySet<string> = new Set(LOG_FIELD_KEYS);

/**
 * A copy of `input` holding only allowlisted keys with valid values. Anything else is dropped (key) or
 * replaced by "[dropped]" (value) and counted in `dropped_fields`. `input` may be anything: a non-object,
 * an array, a class instance or an object with getters yields no keys from it (a getter is never invoked).
 */
export function sanitizeFields(input: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let dropped = 0;
  if (typeof input !== 'object' || input === null) {
    return input === undefined ? out : { dropped_fields: 1 };
  }
  if (Array.isArray(input)) return { dropped_fields: 1 };
  for (const key of Object.keys(input)) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (descriptor === undefined || !('value' in descriptor)) {
      dropped += 1;
      continue;
    }
    const value: unknown = descriptor.value;
    if (value === undefined) continue;
    if (!KEYS.has(key)) {
      dropped += 1;
      continue;
    }
    const check = SPECS[key as LogFieldKey];
    if (check(value)) out[key] = value;
    else {
      out[key] = DROPPED;
      dropped += 1;
    }
  }
  if (dropped > 0) out.dropped_fields = dropped;
  return out;
}

/**
 * The message as logged and whether it was replaced: phone numbers masked, control characters removed, at
 * most MAX_MESSAGE_LENGTH characters. A message that then still holds an `@` or a run of 7 or more digits is
 * replaced whole by MESSAGE_REDACTED (it may be an address or an identifier, and cutting it would leave its
 * first part), and so is a message that is not a string (DROPPED). `dropped` is true for both, so the caller
 * can count it. A message is meant to be a literal; this is the backstop for one that is not.
 */
export function messageForLog(message: unknown): { text: string; dropped: boolean } {
  if (typeof message !== 'string') return { text: DROPPED, dropped: true };
  const scrubbed = redactPhones(message).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
  // Judged on the WHOLE message, before the cut: a cut can end inside a run of digits (leaving fewer than 7)
  // or just before an `@`, and what is left would then pass as harmless.
  if (/[0-9]{7,}|@/.test(scrubbed)) return { text: MESSAGE_REDACTED, dropped: true };
  return { text: scrubbed.slice(0, MAX_MESSAGE_LENGTH), dropped: false };
}

/** The message as logged (see messageForLog). */
export function sanitizeMessage(message: unknown): string {
  return messageForLog(message).text;
}

/**
 * The fields of a line: `sanitizeFields(fields)` with what was dropped elsewhere for the same line (the
 * message, the bindings of a child logger) added to ONE `dropped_fields` count. A line therefore carries the
 * key once, with the total.
 */
export function lineFields(fields: unknown, extraDropped: number): Record<string, unknown> {
  const out = sanitizeFields(fields);
  const own = typeof out.dropped_fields === 'number' ? out.dropped_fields : 0;
  const total = own + carriedDrops(fields) + extraDropped;
  if (total > 0) out.dropped_fields = total;
  return out;
}

/**
 * What logFields dropped from the objects it returned. The count travels beside the object, not in it: a
 * `dropped_fields` key in the object would itself be dropped by the logger's own pass (a caller cannot set
 * it) and counted as ONE, whatever the number was.
 */
const CARRIED = new WeakMap<object, number>();
const carriedDrops = (fields: unknown): number =>
  typeof fields === 'object' && fields !== null ? (CARRIED.get(fields) ?? 0) : 0;

/**
 * The bindings of a child logger and how many values they dropped. The count is NOT left in the bindings
 * (pino prints them in front of every line, so a second `dropped_fields` from the call would be a
 * duplicate key in one JSON object); the logger adds it to each line's single count instead.
 */
export function bindingFields(fields: unknown): {
  bindings: Record<string, unknown>;
  dropped: number;
} {
  const bindings = sanitizeFields(fields);
  const own = typeof bindings.dropped_fields === 'number' ? bindings.dropped_fields : 0;
  delete bindings.dropped_fields;
  return { bindings, dropped: own + carriedDrops(fields) };
}

/**
 * An approved fields-builder for the lint rule: `logger.info('x', logFields({ ... }))`. It returns the
 * sanitised copy typed as LogFields (what the logger would have made of it anyway).
 */
export function logFields(fields: LogFields): LogFields {
  const out = sanitizeFields(fields);
  const dropped = typeof out.dropped_fields === 'number' ? out.dropped_fields : 0;
  delete out.dropped_fields;
  if (dropped > 0) CARRIED.set(out, dropped);
  return out as LogFields;
}
