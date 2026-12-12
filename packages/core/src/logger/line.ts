import {
  configIssueCodes,
  errorFields,
  type LiteralMessage,
  type LogFields,
  type LogLevel,
} from './fields';
import { lineFields, messageForLog } from './sanitize';
import { writeConsoleLine } from './sink';

/**
 * One JSON line on the console, for code that cannot use the pino logger (the edge proxy, start-up checks and
 * the command-line entrypoints). Fields and message pass through the same run-time sanitiser as the logger.
 */
export function logLine<S extends string>(
  level: LogLevel,
  message: LiteralMessage<S>,
  fields: LogFields = {},
): void {
  const msg = messageForLog(message);
  const line = JSON.stringify({
    level,
    msg: msg.text,
    ...lineFields(fields, msg.dropped ? 1 : 0),
  });
  writeConsoleLine(
    level === 'error' || level === 'fatal' ? 'error' : level === 'warn' ? 'warn' : 'info',
    line,
  );
}

/**
 * The failure line of a command-line entrypoint: a literal message plus the error's name, kind, code and class
 * (errorFields), and, for a configuration error, the variable names it lists as "NAME: missing" or "NAME:
 * invalid" (configIssueCodes). Never the error's message or stack, whatever the environment.
 */
export function logFailure<S extends string>(message: LiteralMessage<S>, error: unknown): void {
  const fields: LogFields = errorFields(error);
  if (error instanceof Error && error.name === 'ConfigError') {
    const raw: unknown = (error as { issues?: unknown }).issues;
    const texts = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
    fields.issues = configIssueCodes(texts);
  }
  logLine('error', message, fields);
}
