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
 * `msg` and in object fields are masked to the last 4 digits; message bodies are never logged.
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
    redact: {
      paths: ['body', 'message_body', 'text', '*.body', '*.message_body'],
      censor: '[redacted]',
    },
    hooks: {
      logMethod(this: Logger, args: unknown[], method: (...a: unknown[]) => void) {
        const redacted = args.map((arg) => (typeof arg === 'string' ? redactPhones(arg) : arg));
        method.apply(this, redacted);
      },
    },
  };
  const logger = options.destination ? pino(pinoOptions, options.destination) : pino(pinoOptions);
  return options.bindings ? withContext(logger, options.bindings) : logger;
}

/** Child logger carrying request_id, agency_id and user_id on every line. */
export function withContext(logger: Logger, context: LogContext): Logger {
  return logger.child(context);
}
