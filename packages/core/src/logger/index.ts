import { format } from 'node:util';
import { pino, type DestinationStream, type Logger as PinoLogger } from 'pino';
import { redactPhones, redactValue } from './redact';

export { maskPhone, redactPhones, redactValue } from './redact';

export type Logger = PinoLogger;

export interface LogContext {
  request_id?: string;
  agency_id?: string;
  user_id?: string;
}

export interface LoggerOptions {
  level?: string;
  /** Defaults to stdout. Tests pass a stream to capture lines. */
  destination?: DestinationStream;
  bindings?: LogContext;
}

/**
 * JSON-lines logger. Every line has `ts` (ISO 8601), `level` (label) and `msg`. Phone numbers in
 * `msg`, objects, errors and child bindings are masked to the last 4 digits on a best-effort basis,
 * and body-like keys are censored. This is defence in depth only: callers must not log phone numbers
 * or message bodies.
 */
export function createLogger(options: LoggerOptions = {}): Logger {
  const pinoOptions = {
    level: options.level ?? 'info',
    base: null,
    messageKey: 'msg',
    timestamp: () => `,"ts":"${new Date().toISOString()}"`,
    formatters: {
      level: (label: string) => ({ level: label }),
      log: (object: Record<string, unknown>) => redactValue(object) as Record<string, unknown>,
    },
    hooks: {
      logMethod(this: Logger, args: unknown[], method: (...a: unknown[]) => void) {
        method.apply(this, prepareArgs(args));
      },
    },
  };
  // Explicit synchronous stdout: lines are never lost or reordered when a process exits right after logging.
  const logger = pino(pinoOptions, options.destination ?? pino.destination({ fd: 1, sync: true }));
  // pino's formatters.bindings does not run for child bindings, so redact them here. Children are
  // created with Object.create(parent), so this own property is inherited by every descendant.
  const originalChild = logger.child;
  Object.defineProperty(logger, 'child', {
    configurable: true,
    writable: true,
    value: function child(this: Logger, bindings: Record<string, unknown>, childOptions?: object) {
      return Reflect.apply(originalChild, this, [redactValue(bindings), childOptions]) as Logger;
    },
  });
  return options.bindings ? withContext(logger, options.bindings) : logger;
}

/**
 * Redact log call arguments before pino sees them: an Error as first argument becomes an object
 * with a redacted `err`; object arguments are redacted; and the message is formatted here, so that
 * printf-style interpolations are redacted as part of the final msg.
 */
function prepareArgs(args: unknown[]): unknown[] {
  const rest = [...args];
  let merge: unknown;
  const first = rest[0];
  if (first instanceof Error) {
    merge = { err: first };
    rest[0] = first.message;
  } else if (typeof first === 'object' && first !== null) {
    merge = rest.shift();
  }
  const out: unknown[] = [];
  if (merge !== undefined) out.push(redactValue(merge));
  if (rest.length > 0) {
    const [format, ...params] = rest;
    const text =
      params.length > 0
        ? format_(
            String(format),
            params.map((p) => (typeof p === 'object' ? redactValue(p) : p)),
          )
        : String(format);
    out.push(redactPhones(text));
  }
  return out;
}

function format_(template: string, params: unknown[]): string {
  return format(template, ...params);
}

/** Child logger carrying request_id, agency_id and user_id on every line. */
export function withContext(logger: Logger, context: LogContext): Logger {
  return logger.child(context);
}
