import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLogger,
  CONFIG_VARIABLES,
  DROPPED,
  MESSAGE_REDACTED,
  configIssueCodes,
  ERROR_CLASSES,
  errorClassOf,
  errorFields,
  logFields,
  logLine,
  sanitizeFields,
  sanitizeMessage,
  logError,
  maskEmail,
  maskPhone,
  redactPhones,
  withContext,
  type LogFields,
  type LogLevel,
  type Logger,
} from './index';

/** Pass fields the type checker would refuse, to prove the run-time scrubber still holds behind it. */
const loose = (fields: object): LogFields => fields as unknown as LogFields;
/**
 * Log through Reflect, with a message and fields of any type: what the type checker and the lint rule refuse,
 * to prove the run-time allowlist holds behind them.
 */
const emit = (log: Logger, level: LogLevel, message: unknown, fields?: unknown): void => {
  (Reflect.get(log, level) as (m: unknown, f?: unknown) => void)(message, fields);
};

/** A child logger with bindings of any shape, for the same reason as `emit`. */
const childOf = (log: Logger, fields: unknown): Logger =>
  (Reflect.get(log, 'child') as (f: unknown) => Logger)(fields);

function capture(): { lines: () => Record<string, unknown>[]; stream: Writable } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      chunks.push(chunk.toString());
      cb();
    },
  });
  return {
    stream,
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

describe('phone redaction', () => {
  it('masks a phone number to its last 4 digits', () => {
    expect(maskPhone('+14155550123')).toBe('***0123');
    expect(maskPhone('(415) 555-0123')).toBe('***0123');
  });

  it('masks phone numbers in free text and leaves other text alone', () => {
    expect(redactPhones('sent to +14155550123 and (415) 555-0199 ok')).toBe(
      'sent to ***0123 and ***0199 ok',
    );
    expect(redactPhones('date 2026-12-12 count 12345')).toBe('date 2026-12-12 count 12345');
  });

  it('does not touch UUIDs', () => {
    const id = '12345678-1234-1234-1234-123456789012';
    expect(redactPhones(`agency ${id}`)).toBe(`agency ${id}`);
  });
});

describe('logger', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('writes JSON lines with ts, level and msg', () => {
    const { stream, lines } = capture();
    createLogger({ destination: stream }).info('hello');
    const [line] = lines();
    expect(line).toMatchObject({ level: 'info', msg: 'hello' });
    expect(typeof line?.ts).toBe('string');
    expect(Number.isNaN(Date.parse(line?.ts as string))).toBe(false);
    expect(line).not.toHaveProperty('pid');
  });

  it('carries request_id, agency_id and user_id from child bindings', () => {
    const { stream, lines } = capture();
    const log = withContext(createLogger({ destination: stream }), {
      request_id: 'r1',
      agency_id: 'a1',
      user_id: 'u1',
    });
    log.warn('scoped');
    expect(lines()[0]).toMatchObject({
      level: 'warn',
      msg: 'scoped',
      request_id: 'r1',
      agency_id: 'a1',
      user_id: 'u1',
    });
  });

  it('respects the level threshold', () => {
    const { stream, lines } = capture();
    createLogger({ level: 'warn', destination: stream }).info('quiet');
    expect(lines()).toHaveLength(0);
  });

  it('does not interpret format directives in a message', () => {
    const { stream, lines } = capture();
    createLogger({ destination: stream }).info('100% %s %d done');
    expect(lines()[0]?.msg).toBe('100% %s %d done');
  });
});

describe('F3: one dropped_fields per line', () => {
  /** The raw text of what the logger wrote, to count keys in the string rather than in a parsed object. */
  function rawCapture(): { raw: () => string; stream: Writable } {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });
    return { stream, raw: () => chunks.join('') };
  }
  const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

  it('F3: a child that dropped fields and a call that drops more emit ONE "dropped_fields" with the total', () => {
    const { stream, raw } = rawCapture();
    const child = childOf(createLogger({ destination: stream }), {
      request_id: 'r1',
      email: 'a@b.test',
      phone: '+14155550123',
    });
    emit(child, 'info', 'x', { status: 200, body: 'secret', note: 'hi', route: 'not a route' });
    const text = raw();
    expect(occurrences(text, '"dropped_fields"')).toBe(1);
    const line = JSON.parse(text.trim()) as Record<string, unknown>;
    // two dropped by the child's bindings, three by the call (body, note, and the invalid route value)
    expect(line.dropped_fields).toBe(5);
    expect(line.request_id).toBe('r1');
    expect(text).not.toContain('secret');
    expect(text).not.toContain('a@b.test');
  });

  it('F3: the count accumulates through nested children and a redacted message', () => {
    const { stream, raw } = rawCapture();
    const log = childOf(
      childOf(createLogger({ destination: stream }), { request_id: 'r1', x: 1 }),
      { agency_id: 'a1', y: 2 },
    );
    emit(log, 'warn', 'mail ada@example.test', { z: 3 });
    emit(log, 'warn', 'fine');
    const [first, second] = raw()
      .split('\n')
      .filter(Boolean)
      .map((l) => ({ l, o: JSON.parse(l) as Record<string, unknown> }));
    expect(occurrences(first?.l ?? '', '"dropped_fields"')).toBe(1);
    expect(first?.o.dropped_fields).toBe(1 + 1 + 1 + 1);
    expect(first?.o.msg).toBe('message_redacted');
    expect(occurrences(second?.l ?? '', '"dropped_fields"')).toBe(1);
    expect(second?.o.dropped_fields).toBe(2);
  });

  it('F3: a child that dropped nothing adds no key at all', () => {
    const { stream, raw } = rawCapture();
    createLogger({ destination: stream }).child({ request_id: 'r1' }).info('ok');
    expect(occurrences(raw(), 'dropped_fields')).toBe(0);
  });
});

describe('phone redaction', () => {
  it('masks a phone number to its last 4 digits', () => {
    expect(maskPhone('+14155550123')).toBe('***0123');
    expect(maskPhone('(415) 555-0123')).toBe('***0123');
  });

  it('masks phone numbers in free text and leaves other text alone', () => {
    expect(redactPhones('sent to +14155550123 and (415) 555-0199 ok')).toBe(
      'sent to ***0123 and ***0199 ok',
    );
    expect(redactPhones('date 2026-12-12 count 12345')).toBe('date 2026-12-12 count 12345');
  });

  it('does not touch UUIDs', () => {
    const id = '12345678-1234-1234-1234-123456789012';
    expect(redactPhones(`agency ${id}`)).toBe(`agency ${id}`);
  });

  it('catches phone numbers in url-encoded, prefixed and suffixed forms', () => {
    for (const text of [
      'To=%2B14155550123',
      'id-14155550123',
      'contact_4155550123',
      '+14155550123x',
    ]) {
      expect(redactPhones(text), text).not.toContain('4155550123');
    }
  });

  it('leaves ISO timestamps, epoch-ms strings and Dates untouched', () => {
    expect(redactPhones('at 2026-12-12 10:00:00 and 2026-12-12T10:00:00.123Z')).toBe(
      'at 2026-12-12 10:00:00 and 2026-12-12T10:00:00.123Z',
    );
    expect(redactPhones('t=1765500000000')).toBe('t=1765500000000');
  });
});

describe('K2: the run-time allowlist', () => {
  const PHONE = '+14155550123';
  const setup = () => {
    const c = capture();
    return {
      log: createLogger({ destination: c.stream }),
      raw: () => JSON.stringify(c.lines()),
      lines: c.lines,
    };
  };

  it('K2: a variable fields object with email, phone and arbitrary keys is dropped at run time', () => {
    const { log, lines, raw } = setup();
    const fields = {
      email: 'ada@example.test',
      phone: PHONE,
      to: PHONE,
      body: 'secret text',
      first_name: 'Ada',
      anything: { nested: 'x' },
      request_id: 'r1',
    };
    emit(log, 'info', 'x', fields);
    const [line] = lines();
    expect(line).toMatchObject({ request_id: 'r1', dropped_fields: 6, msg: 'x' });
    for (const key of ['email', 'phone', 'to', 'body', 'first_name', 'anything']) {
      expect(line, key).not.toHaveProperty(key);
    }
    for (const secret of ['ada@example', '4155550123', 'secret text', 'Ada', 'nested']) {
      expect(raw(), secret).not.toContain(secret);
    }
  });

  it('K2: the same holds for an aliased logger, a bound method, an assigned object and a cast', () => {
    const { log, raw } = setup();
    // Every way a call can escape the lint rule still goes through the same logger.
    const detached = Reflect.get(log, 'info') as (m: unknown, f?: unknown) => void;
    const bound = (Reflect.get(log, 'warn') as (m: unknown, f?: unknown) => void).bind(log);
    const target: Record<string, unknown> = { request_id: 'r1' };
    Object.assign(target, { email: 'a@b.test' });
    emit(log, 'info', 'a', target);
    detached('b', { phone: PHONE });
    bound('c', { [`pho${'ne'}`]: PHONE });
    (Reflect.get(log, 'child') as (f: unknown) => Logger)({ email: 'a@b.test' }).info('d');
    expect(raw()).not.toContain('a@b.test');
    expect(raw()).not.toContain('4155550123');
    expect(raw()).toContain('dropped_fields');
  });

  it('K2: a phone number as the route is dropped, and so is any route that is not a template', () => {
    const { log, lines } = setup();
    log.info('r', { route: PHONE });
    log.info('r', { route: '/api/agencies/:agencyId/contacts' });
    log.info('r', { route: '/api/x?q=4155550123' });
    log.info('r', { route: '/api/contacts/4155550123' });
    log.info('r', { route: '/api/agencies/[agencyId]/contacts.json' });
    log.info('r', { route: 'api/no-leading-slash' });
    const routes = lines().map((l) => l.route);
    expect(routes).toEqual([
      DROPPED,
      '/api/agencies/:agencyId/contacts',
      DROPPED,
      DROPPED,
      '/api/agencies/[agencyId]/contacts.json',
      DROPPED,
    ]);
    expect(lines()[0]).toMatchObject({ dropped_fields: 1 });
    expect(lines()[1]).not.toHaveProperty('dropped_fields');
  });

  it('validates values per key: ids, numbers, enums, masked values and the issues vocabulary', () => {
    const ok = {
      ts: '2026-12-12T10:00:00.000Z',
      request_id: '12345678-1234-1234-1234-123456789012',
      agency_id: 'agency_1',
      job_id: 'job:42',
      status: 200,
      duration_ms: 12.5,
      method: 'POST',
      signal: 'SIGTERM',
      tt_env: 'production',
      test_issuer_allowed: false,
      phone_masked: '***0123',
      email_masked: 'a***@example.com',
      error_kind: 'database',
      error_class: 'database_integrity',
      error_name: 'DomainError',
      error_code: '23505',
      issues: ['TT_ENV: missing', 'DATABASE_URL: invalid'],
    };
    expect(sanitizeFields(ok)).toEqual(ok);
    const bad = {
      ts: 'yesterday',
      request_id: 'has space',
      agency_id: '4155550123',
      job_id: `x${PHONE}`,
      status: Number.NaN,
      duration_ms: Number.POSITIVE_INFINITY,
      count: 4155550123,
      method: 'get',
      signal: 'SIGKILL',
      tt_env: 'staging',
      test_issuer_allowed: 'yes',
      phone_masked: PHONE,
      email_masked: 'ada@example.com',
      error_kind: 'weird',
      error_class: 'duplicate key value',
      error_name: 'a b',
      error_code: 'a@b.test',
      issues: ['TT_ENV: invalid (value was secret)'],
      dropped_fields: 0,
    };
    const result = sanitizeFields(bad);
    for (const key of Object.keys(bad).filter((k) => k !== 'dropped_fields')) {
      expect(result[key], key).toBe(DROPPED);
    }
    expect(result.dropped_fields).toBe(Object.keys(bad).length);
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('refuses getters, non-objects and arrays as a fields object', () => {
    let called = false;
    const sneaky = {
      get request_id(): string {
        called = true;
        return 'r1';
      },
    };
    expect(sanitizeFields(sneaky)).toEqual({ dropped_fields: 1 });
    expect(called).toBe(false);
    expect(sanitizeFields('+14155550123')).toEqual({ dropped_fields: 1 });
    expect(sanitizeFields([{ request_id: 'r1' }])).toEqual({ dropped_fields: 1 });
    expect(sanitizeFields(undefined)).toEqual({});
    expect(sanitizeFields({ request_id: undefined })).toEqual({});
  });

  it('K2: a message holding an email or a phone number is scrubbed, cut and capped', () => {
    expect(sanitizeMessage('sent to +14155550123 ok')).toBe('sent to ***0123 ok');
    // F4: a message that still holds an address or a long number is replaced WHOLE, never cut (a cut would
    // leave the local part of an address or the first part of a number).
    expect(sanitizeMessage('failed for ada@example.test today')).toBe(MESSAGE_REDACTED);
    expect(sanitizeMessage('ref 1234567 here')).toBe(MESSAGE_REDACTED);
    expect(sanitizeMessage('id 12345678901 here')).toBe('id ***8901 here');
    expect(sanitizeMessage('x'.repeat(500))).toHaveLength(200);
    expect(sanitizeMessage('line\nbreak\u0007bell')).toBe('line break bell');
    expect(sanitizeMessage(42 as unknown as string)).toBe(DROPPED);
    const { log, raw } = setup();
    emit(log, 'info', 'mail ada@example.test and +14155550123');
    emit(log, 'info', 'call +14155550123 now');
    expect(raw()).not.toContain('example.test');
    expect(raw()).not.toContain('4155550123');
  });

  it('F4: a message with an @ or a run of 7 or more digits is replaced whole by a fixed marker and counted', () => {
    expect(MESSAGE_REDACTED).toBe('message_redacted');
    for (const message of [
      'failed for ada@example.test',
      '@ada',
      'order 1234567',
      'x'.repeat(190) + ' ada@example.test',
    ]) {
      expect(sanitizeMessage(message), message).toBe('message_redacted');
    }
    // Digits that are only a masked phone number, or a short count, stay.
    expect(sanitizeMessage('sent to +14155550123')).toBe('sent to ***0123');
    expect(sanitizeMessage('retry 123456 of 3')).toBe('retry 123456 of 3');
    const { log, raw, lines } = setup();
    emit(log, 'info', 'mail ada@example.test now', { status: 200 });
    emit(log, 'info', 'plain');
    const [redacted, plain] = lines();
    expect(redacted).toMatchObject({ msg: 'message_redacted', status: 200, dropped_fields: 1 });
    expect(plain).toEqual(expect.not.objectContaining({ dropped_fields: expect.anything() }));
    expect(raw()).not.toContain('ada');
    expect(raw()).not.toContain('example.test');
  });

  it('K2: logLine applies the same rules', () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      const through = logLine as (level: LogLevel, message: unknown, fields?: unknown) => void;
      through('info', 'ok', { email: 'a@b.test', request_id: 'r1' });
      through('info', 'to +14155550123 now');
      const lines = spy.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);
      expect(lines[0]).toEqual({ level: 'info', msg: 'ok', request_id: 'r1', dropped_fields: 1 });
      expect(lines[1]?.msg).toBe('to ***0123 now');
    } finally {
      spy.mockRestore();
    }
  });

  it('logFields is an approved builder that sanitises whatever it is given', () => {
    // The count of what it dropped is not a key of the object (the logger would drop that key and count
    // it as one): it travels beside it and the logger adds it to the line.
    expect(logFields(loose({ email: 'a@b.test', status: 200 }))).toEqual({ status: 200 });
  });

  it('fix 5: a line built with logFields reports how many fields were dropped, not always 1', () => {
    const { log, lines, raw } = setup();
    log.info(
      'request',
      logFields(loose({ email: 'a@b.test', token: 't', note: 'n', status: 200 })),
    );
    log.info('request', logFields(loose({ email: 'a@b.test', status: 201 })));
    log.info('request', logFields({ status: 202 }));
    // Dropped in the fields, in the message and in a child's bindings: one count, the sum.
    log
      .child(logFields(loose({ request_id: 'r1', secret: 's', other: 'o' })))
      .info('mail ada@example.test', logFields(loose({ status: 203, a: 1, b: 2, c: 3 })));
    const [three, one, none, sum] = lines();
    expect(three).toMatchObject({ status: 200, dropped_fields: 3 });
    expect(one).toMatchObject({ status: 201, dropped_fields: 1 });
    expect(none).toMatchObject({ status: 202 });
    expect(none).not.toHaveProperty('dropped_fields');
    expect(sum).toMatchObject({ request_id: 'r1', status: 203, dropped_fields: 2 + 1 + 3 });
    expect(raw().match(/dropped_fields/g)).toHaveLength(3);
    expect(raw()).not.toContain('a@b.test');
  });

  it('fix 6: a message is judged before it is cut, so a cut cannot hide an address or a long number', () => {
    // The @ sits after the 200th character; the digit run straddles it (4 digits before the cut, 4 after).
    const lateAddress = 'x'.repeat(205) + ' ada@example.test';
    const straddling = 'y'.repeat(196) + '12345678';
    expect(lateAddress.slice(0, 200)).not.toMatch(/@/);
    expect(straddling.slice(0, 200)).not.toMatch(/[0-9]{7,}/);
    expect(sanitizeMessage(lateAddress)).toBe(MESSAGE_REDACTED);
    expect(sanitizeMessage(straddling)).toBe(MESSAGE_REDACTED);
    // A long harmless message is still cut to 200 characters.
    expect(sanitizeMessage('z'.repeat(300))).toBe('z'.repeat(200));
    const { log, lines } = setup();
    emit(log, 'info', lateAddress);
    expect(lines()[0]).toMatchObject({ msg: MESSAGE_REDACTED, dropped_fields: 1 });
  });
});

describe('typed log fields', () => {
  it('masks a phone number to a MaskedPhone and an email to its first letter and domain', () => {
    const { stream, lines } = capture();
    createLogger({ destination: stream }).info('contact seen', {
      contact_id: 'c1',
      phone_masked: maskPhone('(415) 555-0123'),
      email_masked: maskEmail('Ada.Lovelace@Example.com'),
    });
    expect(lines()[0]).toMatchObject({
      contact_id: 'c1',
      phone_masked: '***0123',
      email_masked: 'A***@Example.com',
    });
    expect(lines()[0]).not.toHaveProperty('dropped_fields');
    expect(maskEmail('not an email')).toBe('***');
  });
});

describe('K2: errors are logged by class, never by text', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const failure = Object.assign(new Error('duplicate key value: Key (phone)=(+14155550123)'), {
    code: '23505',
  });

  it('K2: error_class comes from a fixed set and is never derived from the message', () => {
    expect(errorClassOf(failure)).toBe('database_integrity');
    expect(errorClassOf(new TypeError('x'))).toBe('type_error');
    expect(errorClassOf(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))).toBe('network');
    expect(errorClassOf(Object.assign(new Error('x'), { code: '40001' }))).toBe(
      'database_serialization',
    );
    expect(errorClassOf('a string')).toBe('non_error');
    expect(errorClassOf(new Error('a message that names +14155550123'))).toBe('unknown');
    for (const e of [failure, new Error('anything'), new RangeError('r'), 'x', null]) {
      expect(ERROR_CLASSES).toContain(errorClassOf(e));
    }
    expect(errorFields(failure)).toEqual({
      error_name: 'Error',
      error_kind: 'database',
      error_code: '23505',
      error_class: 'database_integrity',
    });
    expect(errorFields('secret string')).toEqual({
      error_name: 'NonError',
      error_kind: 'unknown',
      error_class: 'non_error',
    });
  });

  it('refuses an unsafe code or name from a hostile error object', () => {
    const hostile = Object.assign(new Error('x'), { code: '+14155550123 and more', name: 'a b' });
    const fields = errorFields(hostile);
    expect(fields.error_code).toBeUndefined();
    expect(fields.error_name).toBe('Error');
  });

  it('K2: production mode never emits raw error text, whatever TT_ENV says', () => {
    for (const ttEnv of ['production', 'development', 'test']) {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('TT_ENV', ttEnv);
      const { stream, lines } = capture();
      logError(createLogger({ destination: stream }), 'insert failed', failure, { job_id: 'j1' });
      const line = lines()[0] ?? {};
      expect(line).toMatchObject({
        level: 'error',
        msg: 'insert failed',
        job_id: 'j1',
        error_name: 'Error',
        error_code: '23505',
        error_kind: 'database',
        error_class: 'database_integrity',
      });
      expect(line, ttEnv).not.toHaveProperty('error_message');
      expect(line, ttEnv).not.toHaveProperty('error_stack');
      expect(JSON.stringify(line), ttEnv).not.toContain('duplicate key');
      expect(JSON.stringify(line), ttEnv).not.toContain('4155550123');
    }
  });

  it('adds the scrubbed message and stack only outside production, in development and test', () => {
    vi.stubEnv('NODE_ENV', 'development');
    for (const ttEnv of ['development', 'test']) {
      vi.stubEnv('TT_ENV', ttEnv);
      const { stream, lines } = capture();
      logError(createLogger({ destination: stream }), 'insert failed', failure);
      const line = lines()[0] ?? {};
      expect(line.error_message, ttEnv).toContain('duplicate key value');
      expect(JSON.stringify(line), ttEnv).not.toContain('4155550123');
      expect(String(line.error_stack)).toContain('duplicate key value');
    }
    vi.stubEnv('TT_ENV', 'production');
    const { stream, lines } = capture();
    logError(createLogger({ destination: stream }), 'insert failed', failure);
    expect(lines()[0]).not.toHaveProperty('error_message');
  });

  it('has no public way to log an error message: the fields have no such key', () => {
    const { stream, lines } = capture();
    emit(createLogger({ destination: stream }), 'error', 'x', {
      error_message: 'boom',
      error_stack: 'at x',
      request_id: 'r1',
    });
    expect(lines()[0]).toMatchObject({ request_id: 'r1', dropped_fields: 2 });
    expect(lines()[0]).not.toHaveProperty('error_message');
    expect(lines()[0]).not.toHaveProperty('error_stack');
  });
});

describe('K2: the issues vocabulary', () => {
  it('names every variable of every configuration schema, so a real configuration error is loggable', async () => {
    const { runtimeConfigSchema, ownerConfigSchema, adminConfigSchema, provisionConfigSchema } =
      await import('../config');
    const { authConfigSchema } = await import('../auth/config');
    const { messagingConfigSchema } = await import('../messaging/config');
    const names = new Set<string>(CONFIG_VARIABLES);
    for (const schema of [
      runtimeConfigSchema,
      ownerConfigSchema,
      adminConfigSchema,
      provisionConfigSchema,
      authConfigSchema,
      messagingConfigSchema,
    ]) {
      for (const key of Object.keys(schema.shape)) expect(names.has(key), key).toBe(true);
    }
  });

  it('reduces a ConfigError text to the vocabulary and never keeps the parse message', () => {
    expect(
      configIssueCodes([
        'TT_ENV: missing',
        'SESSION_SECRET: invalid (must be at least 43 characters, got "hunter2")',
        'SOMETHING_ELSE: invalid',
        'free text with +14155550123',
        'TT_ENV: missing',
      ]),
    ).toEqual(['TT_ENV: missing', 'SESSION_SECRET: invalid', 'configuration could not be loaded']);
    expect(configIssueCodes([])).toEqual(['configuration could not be loaded']);
  });

  it('keeps the rule code of an issue, and only a code of the vocabulary', () => {
    expect(
      configIssueCodes([
        'DATABASE_URL: invalid (must carry "hunter2") [sslmode]',
        'AUTH_ISSUER: invalid (x) [https_required]',
        'AUTH_ISSUER: invalid (y) [issuer_not_allowed]',
        'SESSION_SECRET: invalid (z) [hunter]',
      ]),
    ).toEqual([
      'DATABASE_URL: invalid (sslmode)',
      'AUTH_ISSUER: invalid (https_required)',
      'AUTH_ISSUER: invalid (issuer_not_allowed)',
      'SESSION_SECRET: invalid',
    ]);
  });
});
describe('D6: phone numbers in other scripts, separators and zero-width padding', () => {
  const masked = '***0123';
  it.each([
    ['Arabic-Indic digits', '+\u0661\u0664\u0661\u0665\u0665\u0665\u0665\u0660\u0661\u0662\u0663'],
    [
      'Extended Arabic-Indic digits',
      '+\u06F1\u06F4\u06F1\u06F5\u06F5\u06F5\u06F5\u06F0\u06F1\u06F2\u06F3',
    ],
    ['Devanagari digits', '+\u0967\u096A\u0967\u096B\u096B\u096B\u096B\u0966\u0967\u0968\u0969'],
    ['Devanagari with spaces', '\u096A\u0967\u096B \u096B\u096B\u096B \u0966\u0967\u0968\u0969'],
    ['U+2010 hyphen', '415\u2010555\u20100123'],
    ['figure dash U+2012', '415\u2012555\u20120123'],
    ['em dash U+2014', '415\u2014555\u20140123'],
    ['horizontal bar U+2015', '415\u2015555\u20150123'],
    ['minus sign U+2212', '415\u2212555\u22120123'],
    ['zero-width space', '+1415\u200B555\u200B0123'],
    ['zero-width joiner and BOM', '41\u200D55\uFEFF55\u206001\u200C23'],
  ])('masks %s', (_label, number) => {
    const out = redactPhones(`call ${number} now`);
    expect(out).toBe(`call ${masked} now`);
    expect(maskPhone(number)).toBe(masked);
  });

  it('maps digits of every run correctly (0 to 9)', () => {
    expect(redactPhones('\u0660\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668\u0669')).toBe(
      '***6789',
    );
    expect(redactPhones('\u0966\u0967\u0968\u0969\u096A\u096B\u096C\u096D\u096E\u096F')).toBe(
      '***6789',
    );
  });

  it('still leaves UUIDs, ISO timestamps, epoch milliseconds and short numbers alone', () => {
    const id = '123e4567-e89b-12d3-a456-426614174000';
    expect(redactPhones(`id ${id} at 2026-12-12T10:00:00.123Z t=1765500000000 n=12/12/2026`)).toBe(
      `id ${id} at 2026-12-12T10:00:00.123Z t=1765500000000 n=12/12/2026`,
    );
    expect(redactPhones('\u0661\u0662\u0663\u0664')).toBe('1234');
  });
});

describe('N8: the slash is not a phone separator', () => {
  it.each([
    ['a slash date with a time', 'at 2026/12/16 10:00 done'],
    ['a CIDR block', 'allow 192.168.100.200/24 only'],
    ['a plain IPv4 address', 'from 192.168.100.200 now'],
    ['a numeric path', 'GET /v1/1234/5678/9012 ok'],
    ['numeric path segments', 'id 1234/5678/9012'],
  ])('leaves %s alone', (_label, text) => {
    expect(redactPhones(text)).toBe(text);
  });

  it('still masks a number with an adjacent address-like or slash-bearing context', () => {
    expect(redactPhones('call 415-555-0123/24 now')).toBe('call ***0123/24 now');
    expect(redactPhones('ip 10.0.0.1 phone +1 415 555 0123')).toBe('ip 10.0.0.1 phone ***0123');
    // Not an address (octet over 255): still a number shaped like a phone.
    expect(redactPhones('x 415.555.012.3 y')).toBe('x ***0123 y');
  });
});

describe('the messaging log fields', () => {
  it('keeps provider ids, flags and counts, and drops a phone number under them', () => {
    const uuid = '40385f64-5717-4562-b3fc-2c963f66afa6';
    const kept = {
      provider_message_id: `sandbox-${uuid.slice(0, 24)}000000000000`,
      live_sending_enabled: false,
      claimed_count: 2,
      sent_count: 1,
      failed_count: 1,
    };
    expect(sanitizeFields(kept)).toEqual(kept);
    expect(sanitizeFields({ provider_message_id: uuid })).toEqual({ provider_message_id: uuid });
    expect(sanitizeFields({ provider_message_id: '+14155550123' })).toEqual({
      provider_message_id: '[dropped]',
      dropped_fields: 1,
    });
  });
});
