import { pino, type DestinationStream, type Logger as PinoLogger } from 'pino';
import { errorFields, type LiteralMessage, type LogFields, type LogLevel } from './fields';
import { redactPhones } from './redact';
import { bindingFields, lineFields, messageForLog } from './sanitize';

export * from './fields';
export { redactPhones } from './redact';
export {
  DROPPED,
  MAX_MESSAGE_LENGTH,
  MESSAGE_REDACTED,
  logFields,
  sanitizeFields,
  sanitizeMessage,
} from './sanitize';
export { logLine, logFailure } from './line';

/** One log method: a literal message and, optionally, fields from the allowlist. Nothing else compiles. */
export type LogMethod = <S extends string>(message: LiteralMessage<S>, fields?: LogFields) => void;

/**
 * The application logger. `log.info('request', { status: 200 })`: the message is a literal and the
 * fields are `LogFields`. There is no overload that takes an Error, a free-form object or a format string;
 * use `logError` for errors. tools/eslint enforces the same shape in the source text.
 */
export interface Logger extends Record<LogLevel, LogMethod> {
  child(fields: LogFields): Logger;
}

/**
 * Development-only detail, reachable only inside this module: a symbol that is never exported, set only when
 * NODE_ENV is not "production" (whatever TT_ENV says) and TT_ENV is development or test. In a production
 * build no logger has the method at all, so no code path can write a raw error message or stack.
 */
const devDetails = Symbol('devDetails');
interface WithDevDetails {
  [devDetails]?: (level: 'error', message: string, fields: object, error: Error) => void;
}

export type LogContext = Pick<LogFields, 'request_id' | 'agency_id' | 'user_id'>;

export interface LoggerOptions {
  level?: string;
  /** Defaults to stdout. Tests pass a stream to capture lines. */
  destination?: DestinationStream;
  bindings?: LogContext;
}

const LEVELS: readonly LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];

const devDetailsAllowed = (): boolean =>
  process.env.NODE_ENV !== 'production' &&
  (process.env.TT_ENV === 'development' || process.env.TT_ENV === 'test');

/**
 * `inheritedDropped` is what the bindings of this logger and its parents dropped: it is added to the single
 * `dropped_fields` of every line, which is never part of the bindings (a duplicate key in one JSON line).
 */
function wrap(inner: PinoLogger, inheritedDropped = 0): Logger {
  const methods = {} as Record<LogLevel, LogMethod>;
  for (const level of LEVELS) {
    methods[level] = (message, fields) => {
      // Run-time allowlist: unknown keys are dropped, invalid values become "[dropped]", the message is
      // scrubbed and replaced when it still holds an address or a long number. The types and the lint rule
      // keep calls honest; this keeps lines honest.
      const msg = messageForLog(message);
      inner[level](lineFields(fields, inheritedDropped + (msg.dropped ? 1 : 0)), msg.text);
    };
  }
  const logger: Logger & WithDevDetails = {
    ...methods,
    child: (fields) => {
      const { bindings, dropped } = bindingFields(fields);
      return wrap(inner.child(bindings), inheritedDropped + dropped);
    },
  };
  if (devDetailsAllowed()) {
    logger[devDetails] = (level, message, fields, error) => {
      const msg = messageForLog(message);
      inner[level](
        {
          ...lineFields(fields, inheritedDropped + (msg.dropped ? 1 : 0)),
          // Scrubbed of phone numbers and capped; development and test only (see devDetails).
          error_message: redactPhones(error.message).slice(0, 2000),
          ...(error.stack === undefined
            ? {}
            : { error_stack: redactPhones(error.stack).slice(0, 8000) }),
        },
        msg.text,
      );
    };
  }
  return logger;
}

/**
 * JSON-lines logger. Every line has `ts` (ISO 8601), `level` (label) and `msg`. The type of the log
 * methods and the ESLint rule keep content out of the call; as a backstop, phone numbers anywhere in
 * `msg` or the fields are masked to the last 4 digits and body-like keys are censored.
 */
export function createLogger(options: LoggerOptions = {}): Logger {
  const pinoOptions = {
    level: options.level ?? 'info',
    base: null,
    messageKey: 'msg',
    timestamp: () => `,"ts":"${new Date().toISOString()}"`,
    formatters: {
      level: (label: string) => ({ level: label }),
    },
  };
  // Explicit synchronous stdout: lines are never lost or reordered when a process exits right after logging.
  const inner = pino(pinoOptions, options.destination ?? pino.destination({ fd: 1, sync: true }));
  const logger = wrap(inner);
  return options.bindings ? withContext(logger, options.bindings) : logger;
}

/** Child logger carrying request_id, agency_id and user_id on every line. */
export function withContext(logger: Logger, context: LogContext): Logger {
  return logger.child(context);
}

/**
 * Log a caught error at `error` level as its type name, kind, code and class from a fixed set (see
 * `errorFields`), never the raw error object, its message or its stack. In development and test builds only
 * (never when NODE_ENV is "production", whatever TT_ENV says) the scrubbed message and stack are added
 * through a path that exists only inside this module.
 */
export function logError<S extends string>(
  logger: Logger,
  message: LiteralMessage<S>,
  error: unknown,
  fields: LogFields = {},
): void {
  const merged: LogFields = Object.assign({}, fields, errorFields(error));
  const details = (logger as Logger & WithDevDetails)[devDetails];
  if (details !== undefined && error instanceof Error) details('error', message, merged, error);
  else logger.error(message, merged);
}
