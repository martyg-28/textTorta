import { pino, type DestinationStream, type Logger as PinoLogger } from 'pino';
import { errorFields, type LiteralMessage, type LogFields, type LogLevel } from './fields';
import { redactPhones, redactValue } from './redact';

export * from './fields';
export { redactPhones, redactValue } from './redact';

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

export type LogContext = Pick<LogFields, 'request_id' | 'agency_id' | 'user_id'>;

export interface LoggerOptions {
  level?: string;
  /** Defaults to stdout. Tests pass a stream to capture lines. */
  destination?: DestinationStream;
  bindings?: LogContext;
}

const LEVELS: readonly LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];

function wrap(inner: PinoLogger): Logger {
  const methods = {} as Record<LogLevel, LogMethod>;
  for (const level of LEVELS) {
    methods[level] = (message, fields) => {
      // The scrubber still runs over the message and the fields: a backstop, not the rule.
      inner[level](redactValue(fields ?? {}) as object, redactPhones(message));
    };
  }
  return { ...methods, child: (fields) => wrap(inner.child(redactValue(fields) as object)) };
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
 * Log a caught error at `error` level as its class, code and message class (see `errorFields`), never the
 * raw error object. The raw message and stack are added only when TT_ENV is development or test.
 */
export function logError<S extends string>(
  logger: Logger,
  message: LiteralMessage<S>,
  error: unknown,
  fields: LogFields = {},
): void {
  const merged: LogFields = Object.assign({}, fields, errorFields(error));
  logger.error(message, merged);
}
