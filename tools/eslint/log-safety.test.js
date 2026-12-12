import { describe, it } from 'vitest';
import { RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';
import { safeLogCalls } from './log-safety.js';
import { noRawOutput } from './no-raw-output.js';

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const tester = new RuleTester({
  languageOptions: { ecmaVersion: 2024, sourceType: 'module', parser: tseslint.parser },
});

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
    "app.logger.error('failed', { count: 3 })",
    "this.logger.debug('tick', { attempt: 2, queue: 'sms' })",
    "logError(logger, 'failed', error)",
    "logError(logger, 'failed', err, { job_id: id })",
    "logLine('info', 'configuration valid', { tt_env: env })",
    "logFailure('migration failed', error)",
    // The approved fields-builders accept anything: they sanitise at run time.
    "logger.info('request', logFields(fields))",
    "logger.error('failed', errorFields(error))",
    "logger.info('request', undefined)",
    // Creating and deriving loggers is fine; their calls are then checked like any other.
    "const log = createLogger({ level: 'info' }); log.info('started', { count: 1 })",
    "const child = logger.child({ request_id: id }); child.info('x')",
    "logger.child({ request_id: id }).info('x')",
    "const ctx = withContext(logger, { request_id: id }); ctx.info('x')",
    // A parameter typed Logger, with checked calls.
    "function f(sink: Logger) { sink.info('x', { count: 1 }) }",
    "function f(logger: Logger | undefined) { logger?.info('x') }",
    "const h = { logger, log: logger }; h.logger.info('x')",
    // Not logging calls.
    'other.info(message)',
    'logger.info()',
    'format(`x ${y}`)',
    'items.map((x) => x.error)',
    "import { createContact } from '@texttorta/core'; const f = createContact; f(input)",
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
    bad("logLine('info', message)", 'nonLiteralMessage'),
    bad('logFailure(message, error)', 'nonLiteralMessage'),
    // The old argument order.
    bad("logger.info({ request_id: id }, 'request')", 'objectFirst', 'extraArguments'),
    // Content keys and keys outside the allowlist, including the removed raw error keys.
    bad("logger.info('x', { phone })", 'unknownKey'),
    bad("logger.info('x', { email })", 'unknownKey'),
    bad("logger.info('x', { body: text })", 'unknownKey'),
    bad("logger.info('x', { to: p, from: q })", 'unknownKey', 'unknownKey'),
    bad("logger.info('x', { 'phone': p })", 'unknownKey'),
    bad("logger.info('x', { request_id: id, first_name: n })", 'unknownKey'),
    bad("logError(logger, 'x', error, { to: phone })", 'unknownKey'),
    bad("logger.error('x', { error_message: m })", 'unknownKey'),
    bad("logger.error('x', { error_stack: s })", 'unknownKey'),
    // Spread and computed keys.
    bad("logger.info('x', { ...fields })", 'spreadField'),
    bad("logger.info('x', { request_id: id, ...rest })", 'spreadField'),
    bad("logger.info('x', { [name]: 1 })", 'computedKey'),
    bad("logger.info('x', ...args)", 'spreadField'),
    // Errors.
    bad("logger.error(new Error('boom'))", 'rawError'),
    bad('logger.error(err)', 'rawError'),
    bad("logger.warn('x', error)", 'rawError'),
    bad("logger.info('x', { error_code: err })", 'rawError'),
    bad("logger.info('x', { error_class: new TypeError('t') })", 'rawError'),
    // printf-style extras.
    bad("logger.info('x %s', 'a')", 'extraArguments'),
    bad("logger.info('x', { count: 1 }, 'tail')", 'extraArguments'),
    bad("logError(logger, 'x', error, { count: 1 }, 'tail')", 'extraArguments'),

    // K2: fields that are not an object literal or an approved builder.
    // A variable fields object.
    bad("logger.info('x', fields)", 'fieldsNotLiteral'),
    bad("const f = { phone }; logger.info('x', f)", 'fieldsNotLiteral'),
    // Object.assign into fields, or any other call that builds them.
    bad("logger.info('x', Object.assign({}, a, b))", 'fieldsNotLiteral'),
    bad("logger.info('x', build(a))", 'fieldsNotLiteral'),
    bad("logger.info('x', cond ? a : b)", 'fieldsNotLiteral'),
    bad("logError(logger, 'x', error, fields)", 'fieldsNotLiteral'),
    bad("logLine('info', 'x', fields)", 'fieldsNotLiteral'),
    bad('logger.child(ctx)', 'fieldsNotLiteral'),
    bad('withContext(logger, ctx)', 'fieldsNotLiteral'),
    // console with a non-literal second argument, and the inspection methods.
    bad("console.log('x', phone)", 'fieldsNotLiteral'),
    bad("console.info('x', obj)", 'fieldsNotLiteral'),
    bad('console.dir(contact)', 'consoleInspect'),
    bad('console.table(rows)', 'consoleInspect'),
    bad("console.group('x')", 'consoleInspect'),

    // K2: every way of hiding a logger from the checks.
    // Alias.
    bad("const l = logger; l.info('x')", 'aliasLogger'),
    bad('const l = logger; l.info(message)', 'aliasLogger', 'nonLiteralMessage'),
    // A template literal with expressions, through an alias.
    bad('const l = logger; l.info(`sent to ${phone}`)', 'aliasLogger', 'templateMessage'),
    bad("const l = app.logger; l.warn('x', fields)", 'aliasLogger', 'fieldsNotLiteral'),
    bad("let l; l = logger; l.info('x')", 'aliasLogger'),
    bad("const c = console; c.log('x')", 'aliasLogger'),
    bad(
      'const a = logger; const b = a; b.info(message)',
      'aliasLogger',
      'aliasLogger',
      'nonLiteralMessage',
    ),
    bad(
      "import { sink } from '../logger'; const l = sink; l.info(message)",
      'aliasLogger',
      'nonLiteralMessage',
    ),
    bad("import { sink } from '../logger'; sink.info(message)", 'nonLiteralMessage'),
    // Destructured method.
    bad("const { info } = logger; info('x')", 'destructuredLogger'),
    bad('const { info } = logger; info(message)', 'destructuredLogger', 'nonLiteralMessage'),
    bad(
      "const { info, warn } = app.logger; warn('x', fields)",
      'destructuredLogger',
      'fieldsNotLiteral',
    ),
    // Extracted method.
    bad("const i = logger.info; i('x')", 'extractedLogMethod'),
    bad('const i = logger.info; i(message)', 'extractedLogMethod', 'nonLiteralMessage'),
    // Bracket notation.
    bad("logger['info']('x')", 'bracketAccess'),
    bad("logger['info'](message)", 'bracketAccess', 'nonLiteralMessage'),
    bad("logger[level]('x')", 'bracketAccess'),
    bad("console['log'](message)", 'bracketAccess', 'nonLiteralMessage'),
    // A logger held in an object: holder.sink.
    bad("const holder = { sink: logger }; holder.sink.info('x')", 'heldLogger'),
    bad(
      'const holder = { sink: logger }; holder.sink.info(message)',
      'heldLogger',
      'nonLiteralMessage',
    ),
    bad("holder.sink = logger; holder.sink.info('x')", 'heldLogger'),
    bad('holder.sink = logger; holder.sink.info(message)', 'heldLogger', 'nonLiteralMessage'),
    bad('register({ sink: logger })', 'heldLogger'),
    // A logger parameter: only the exported Logger type, and its calls are checked.
    bad('function f(sink: Logger) { sink.info(message) }', 'nonLiteralMessage'),
    bad("function f(sink: Logger) { sink.info('x', fields) }", 'fieldsNotLiteral'),
    bad("const f = (sink: Logger) => sink.info('x', { phone })", 'unknownKey'),
    bad('function f(logger: PinoLogger) { }', 'loggerParamType'),
    bad('function f(sink: { info(m: string): void }) { }', 'loggerParamType'),
    bad('function f(sink: { warn: (m: string) => void }) { }', 'loggerParamType'),
    // .call, .apply, .bind.
    bad("logger.info.call(logger, 'x')", 'indirectCall'),
    bad('logger.info.call(logger, message)', 'indirectCall', 'nonLiteralMessage'),
    bad("logger.info.apply(logger, ['x'])", 'indirectCall'),
    bad("logger.info.bind(logger)('x')", 'indirectCall'),
    bad("const i = logger.info.bind(logger); i('x')", 'indirectCall'),
  ],
});

tester.run('no-raw-output', noRawOutput, {
  valid: [
    "logLine('info', 'ok')",
    'const x = process.env.TT_ENV',
    'process.exit(1)',
    'process.on("SIGTERM", stop)',
    'stream.write(line)',
    'fs.writeSync(fd, line)',
  ],
  invalid: [
    bad('process.stdout.write(`${error.message}\\n`)', 'rawStream'),
    bad("process.stderr.write('failed')", 'rawStream'),
    bad("process['stderr'].write(message)", 'rawStream'),
    bad("globalThis.process.stdout.write('x')", 'rawStream'),
    bad('const out = process.stdout; out.write(m)', 'rawStream'),
    bad('const { stderr } = process; stderr.write(m)', 'rawStream'),
    bad("fs.writeSync(2, 'x')", 'writeSync'),
    bad("writeSync(1, 'x')", 'writeSync'),
  ],
});
