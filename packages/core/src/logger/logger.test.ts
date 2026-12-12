import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  createLogger,
  errorFieldsFor,
  logError,
  maskEmail,
  maskPhone,
  messageClass,
  redactPhones,
  withContext,
  type LogFields,
} from './index';

/** Pass fields the type checker would refuse, to prove the run-time scrubber still holds behind it. */
const loose = (fields: object): LogFields => fields as unknown as LogFields;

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

  it('masks phone numbers in msg and in object fields, and drops message bodies', () => {
    const { stream, lines } = capture();
    const log = createLogger({ destination: stream });
    log.info(
      'sent to +14155550123',
      loose({ to: '+14155550123', body: 'secret text', nested: { phone: '4155550188' } }),
    );
    const [line] = lines();
    expect(line?.msg).toBe('sent to ***0123');
    expect(line?.to).toBe('***0123');
    expect(line?.body).toBe('[redacted]');
    expect(line?.nested).toEqual({ phone: '***0188' });
    expect(JSON.stringify(line)).not.toContain('4155550123');
  });

  it('respects the level threshold', () => {
    const { stream, lines } = capture();
    createLogger({ level: 'warn', destination: stream }).info('quiet');
    expect(lines()).toHaveLength(0);
  });
});

describe('logger redaction hardening', () => {
  const PHONE = '+14155550123';
  const setup = () => {
    const c = capture();
    return {
      log: createLogger({ destination: c.stream }),
      raw: () => JSON.stringify(c.lines()),
      lines: c.lines,
    };
  };

  it('redacts phone numbers in Error message, stack and cause', () => {
    const { log, raw } = setup();
    logError(log, 'send failed', new Error(`failed sending to ${PHONE}`), { request_id: 'r1' });
    log.error(
      'oops',
      loose({ err: new Error(`bad ${PHONE}`, { cause: new Error(`cause ${PHONE}`) }) }),
    );
    expect(raw()).not.toContain('4155550123');
    expect(raw()).toContain('***0123');
  });

  it('redacts phone numbers in child bindings', () => {
    const { log, lines } = setup();
    log.child(loose({ to: PHONE, note: `x ${PHONE}` })).info('hi');
    expect(JSON.stringify(lines())).not.toContain('4155550123');
  });

  it('masks numeric values under phone keys', () => {
    const { log, lines } = setup();
    log.info('n', loose({ phone: 14155550123 }));
    expect(lines()[0]?.phone).toBe('***0123');
  });

  it('does not interpret format directives in a message', () => {
    const { log, lines } = setup();
    log.info('100% %s %d done');
    expect(lines()[0]?.msg).toBe('100% %s %d done');
  });

  it('redacts a phone number that sits in a literal message', () => {
    const { log, raw } = setup();
    log.info('sent to +14155550123');
    expect(raw()).not.toContain('4155550123');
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
    const { log, lines } = setup();
    const d = new Date('2026-12-12T10:00:00.000Z');
    log.info('dates', loose({ when: d, epoch: 1765500000000 }));
    expect(lines()[0]).toMatchObject({ when: d.toISOString(), epoch: 1765500000000 });
  });

  it('masks only phone-named keys, not keys that merely start with from or to', () => {
    const { log, lines } = setup();
    log.info('k', loose({ from_state: 'queued', to_state: 'sent', to: PHONE, From: PHONE }));
    expect(lines()[0]).toMatchObject({
      from_state: 'queued',
      to_state: 'sent',
      to: '***0123',
      From: '***0123',
    });
  });

  it('censors body-like keys at any depth, case-insensitively', () => {
    const { log, lines } = setup();
    log.info(
      'b',
      loose({
        Body: 'secret-a',
        body: 'secret-b',
        message_body: 'secret-c',
        text: 'secret-d',
        content: 'secret-e',
        deep: { a: [{ Content: 'secret-f' }] },
      }),
    );
    const out = JSON.stringify(lines()[0]);
    expect(out).not.toContain('secret-');
    expect(lines()[0]?.Body).toBe('[redacted]');
    expect(lines()[0]?.deep).toEqual({ a: [{ Content: '[redacted]' }] });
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
    expect(maskEmail('not an email')).toBe('***');
  });

  it('reduces an error to name, code, kind and message class, without the message', () => {
    const { stream, lines } = capture();
    const failure = Object.assign(new Error('duplicate key value: Key (phone)=(+14155550123)'), {
      code: '23505',
    });
    logError(createLogger({ destination: stream }), 'insert failed', failure, { job_id: 'j1' });
    const line = lines()[0] ?? {};
    expect(line).toMatchObject({
      level: 'error',
      msg: 'insert failed',
      job_id: 'j1',
      error_name: 'Error',
      error_code: '23505',
      error_kind: 'database',
      error_class: 'duplicate key value',
    });
    expect(JSON.stringify(line)).not.toContain('4155550123');
  });

  it('includes the raw message and stack only in development and test', () => {
    const failure = new Error('boom with detail');
    for (const env of ['development', 'test']) {
      const fields = errorFieldsFor(failure, env);
      expect(fields.error_message).toBe('boom with detail');
      expect(fields.error_stack).toContain('boom with detail');
    }
    for (const env of ['production', undefined, 'staging']) {
      const fields = errorFieldsFor(failure, env);
      expect(fields).not.toHaveProperty('error_message');
      expect(fields).not.toHaveProperty('error_stack');
    }
  });

  it('describes a thrown non-error without echoing it', () => {
    expect(errorFieldsFor('secret string', 'production')).toEqual({
      error_name: 'NonError',
      error_kind: 'unknown',
    });
  });

  it('refuses an unsafe code or name from a hostile error object', () => {
    const hostile = Object.assign(new Error('x'), { code: '+14155550123 and more', name: 'a b' });
    const fields = errorFieldsFor(hostile, 'production');
    expect(fields.error_code).toBeUndefined();
    expect(fields.error_name).toBe('Error');
  });

  it('classifies a message by its leading words only', () => {
    expect(messageClass('invalid input syntax for type uuid: "+14155550123"')).toBe(
      'invalid input syntax for type uuid',
    );
    expect(messageClass('4155550123 failed')).toBe('');
  });
});
