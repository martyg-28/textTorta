// Every call in this file must pass texttorta/safe-log-calls.
declare const logger: { info(...args: unknown[]): void; child(...args: unknown[]): unknown };
declare const log: typeof logger;
declare const fields: object;
declare const id: string;
declare function logError(...args: unknown[]): void;

export function allowed(error: unknown): void {
  logger.info('request');
  logger.info(`a template without expressions`);
  logger.info('request', { request_id: id, status: 200, duration_ms: 3 });
  logger.info('request', { request_id: id });
  logger.info('request', fields);
  log.info('request', { contact_id: id, count: 1 });
  logError(logger, 'failed', error);
  logError(logger, 'failed', error, { job_id: id });
  // Not logging calls: another receiver, and a method that is not a level.
  fields.toString();
  logger.child({ request_id: id });
}
