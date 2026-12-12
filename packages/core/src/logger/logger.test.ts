import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger, maskPhone, redactPhones, withContext } from './index';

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
      { to: '+14155550123', body: 'secret text', nested: { phone: '4155550188' } },
      'sent to +14155550123',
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
