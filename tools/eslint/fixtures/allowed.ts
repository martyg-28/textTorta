// Every call in this file must pass texttorta/safe-log-calls.
declare const logger: { info(...args: unknown[]): void; child(...args: unknown[]): unknown };
declare const log: typeof logger;
declare const fields: object;
declare const id: string;
declare function logError(...args: unknown[]): void;
declare function logFields(fields: object): object;
declare function errorFields(error: unknown): object;
interface Logger {
  info(message: string, fields?: object): void;
}

export function allowed(error: unknown, sink: Logger): void {
  logger.info('request');
  logger.info(`a template without expressions`);
  logger.info('request', { request_id: id, status: 200, duration_ms: 3 });
  logger.info('request', { request_id: id });
  logger.info('request', logFields(fields));
  logger.info('failed', errorFields(error));
  log.info('request', { contact_id: id, count: 1 });
  sink.info('request', { count: 1 });
  logError(logger, 'failed', error);
  logError(logger, 'failed', error, { job_id: id });
  // Not logging calls: another receiver, and a method that is not a level.
  fields.toString();
  logger.child({ request_id: id });
}
