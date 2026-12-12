import { describe, it } from 'vitest';
import { RuleTester } from 'eslint';
import { safeLogCalls } from './log-safety.js';

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const tester = new RuleTester({ languageOptions: { ecmaVersion: 2024, sourceType: 'module' } });

const bad = (code, ...messageIds) => ({
  code,
  errors: messageIds.map((messageId) => ({ messageId })),
});

tester.run('safe-log-calls', safeLogCalls, {
  valid: [
    "logger.info('request')",
    'logger.info(`no expressions`)',
    "logger.info('request', { request_id: id, status: 200 })",
    "logger.warn('refused', { route: '/api/x', error_code: 'forbidden' })",
    "logger.info('request', { 'request_id': id })",
    "logger.info('request', fields)",
    "app.logger.error('failed', { count: 3 })",
    "this.logger.debug('tick', { attempt: 2, queue: 'sms' })",
    "logError(logger, 'failed', error)",
    "logError(logger, 'failed', err, { job_id: id })",
    "logLine('info', 'configuration valid', { tt_env: env })",
    // Not a logging call.
    'other.info(message)',
    'logger.child({ phone })',
    'logger.info()',
    'format(`x ${y}`)',
  ],
  invalid: [
    // A message that is not a literal.
    bad('logger.info(message)', 'nonLiteralMessage'),
    bad('logger.info(`sent to ${phone}`)', 'templateMessage'),
    bad("logger.info('sent to ' + phone)", 'concatMessage'),
    bad("logger.info(prefix + ': ' + phone)", 'concatMessage'),
    bad('logger.info(format(x))', 'nonLiteralMessage'),
    bad("log.warn(cond ? 'a' : phone)", 'nonLiteralMessage'),
    bad('console.log(JSON.stringify({ phone }))', 'nonLiteralMessage'),
    bad('logError(logger, `failed for ${phone}`, error)', 'templateMessage'),
    // The old argument order.
    bad("logger.info({ request_id: id }, 'request')", 'objectFirst', 'extraArguments'),
    // Content keys and keys outside the allowlist.
    bad("logger.info('x', { phone })", 'unknownKey'),
    bad("logger.info('x', { email })", 'unknownKey'),
    bad("logger.info('x', { body: text })", 'unknownKey'),
    bad("logger.info('x', { to: p, from: q })", 'unknownKey', 'unknownKey'),
    bad("logger.info('x', { 'phone': p })", 'unknownKey'),
    bad("logger.info('x', { request_id: id, first_name: n })", 'unknownKey'),
    bad("logError(logger, 'x', error, { to: phone })", 'unknownKey'),
    // Spread and computed keys.
    bad("logger.info('x', { ...fields })", 'spreadField'),
    bad("logger.info('x', { request_id: id, ...rest })", 'spreadField'),
    bad("logger.info('x', { [name]: 1 })", 'computedKey'),
    bad("logger.info('x', ...args)", 'spreadField'),
    // Errors.
    bad("logger.error(new Error('boom'))", 'rawError'),
    bad('logger.error(err)', 'rawError'),
    bad("logger.warn('x', error)", 'rawError'),
    bad("logger.info('x', { error_message: err })", 'rawError'),
    bad("logger.info('x', { error_class: new TypeError('t') })", 'rawError'),
    // printf-style extras.
    bad("logger.info('x %s', 'a')", 'extraArguments'),
    bad("logger.info('x', { count: 1 }, 'tail')", 'extraArguments'),
    bad("logError(logger, 'x', error, { count: 1 }, 'tail')", 'extraArguments'),
  ],
});
