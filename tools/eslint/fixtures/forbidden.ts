// Every call in this file must be refused by texttorta/safe-log-calls. The file is excluded from the
// repository's own lint run and linted on purpose by log-safety.fixture.test.js. Line numbers matter:
// every line of the function body must carry at least one error.
declare const logger: {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  child(...args: unknown[]): unknown;
};
declare const log: typeof logger;
declare const message: string;
declare const phone: string;
declare const fields: object;
declare const level: 'info';
declare function logError(...args: unknown[]): void;
declare function register(...args: unknown[]): void;
interface Logger {
  info(message: string, fields?: object): void;
}

export function forbidden(error: Error, sink: Logger): void {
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
  logger.info('x', fields);
  logger.info('x', Object.assign({}, fields));
  logger.child(fields);
  console.log('x', phone);
  console.dir(fields);
  console.table([fields]);
  const aliased = logger;
  const { warn } = logger;
  const extracted = logger.info;
  logger['info']('x');
  logger[level]('x');
  const holder = { sink: logger };
  register({ sink: logger });
  logger.info.call(logger, 'x');
  logger.info.apply(logger, ['x']);
  logger.info.bind(logger)('x');
  sink.info(message);
  sink.info('x', fields);
  aliased.info(`sent to ${phone}`);
  warn(message);
  extracted(message);
  holder.sink.info(message);
}
