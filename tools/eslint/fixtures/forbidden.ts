// Every call in this file must be refused by texttorta/safe-log-calls. The file is excluded from the
// repository's own lint run and linted on purpose by log-safety.fixture.test.js. Line numbers matter.
declare const logger: {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
};
declare const log: typeof logger;
declare const message: string;
declare const phone: string;
declare const fields: object;
declare function logError(...args: unknown[]): void;

export function forbidden(error: Error): void {
  logger.info(message);
  logger.info(`sent to ${phone}`);
  logger.info('sent to ' + phone);
  logger.info({ request_id: 'r1' }, 'old argument order');
  logger.info('x', { phone });
  logger.info('x', { email: 'a@b.test' });
  logger.info('x', { body: 'hello' });
  logger.info('x', { ...fields });
  logger.info('x', { [message]: 1 });
  logger.warn('x', error);
  logger.error(error);
  log.error(new Error('boom'));
  logger.info('x', { error_code: error });
  logger.info('x %s', 'extra');
  logError(logger, `failed for ${phone}`, error);
  logError(logger, 'x', error, { to: phone });
  console.log(message);
}
