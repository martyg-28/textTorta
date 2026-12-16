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
    log.error(new Error(`failed sending to ${PHONE}`));
    log.error({ err: new Error(`bad ${PHONE}`, { cause: new Error(`cause ${PHONE}`) }) }, 'oops');
    expect(raw()).not.toContain('4155550123');
    expect(raw()).toContain('***0123');
  });

  it('redacts phone numbers in child bindings', () => {
    const { log, lines } = setup();
    log.child({ to: PHONE, note: `x ${PHONE}` }).info('hi');
    expect(JSON.stringify(lines())).not.toContain('4155550123');
  });

  it('masks numeric values under phone keys', () => {
    const { log, lines } = setup();
    log.info({ phone: 14155550123 }, 'n');
    expect(lines()[0]?.phone).toBe('***0123');
  });

  it('redacts printf-style arguments and the final formatted msg', () => {
    const { log, raw } = setup();
    log.info('%o %d', { phone: PHONE }, 14155550123);
    log.info('sent %s', PHONE);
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
    log.info({ when: d, epoch: 1765500000000 }, 'dates');
    expect(lines()[0]).toMatchObject({ when: d.toISOString(), epoch: 1765500000000 });
  });

  it('masks only phone-named keys, not keys that merely start with from or to', () => {
    const { log, lines } = setup();
    log.info({ from_state: 'queued', to_state: 'sent', to: PHONE, From: PHONE }, 'k');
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
      {
        Body: 'secret-a',
        body: 'secret-b',
        message_body: 'secret-c',
        text: 'secret-d',
        content: 'secret-e',
        deep: { a: [{ Content: 'secret-f' }] },
      },
      'b',
    );
    const out = JSON.stringify(lines()[0]);
    expect(out).not.toContain('secret-');
    expect(lines()[0]?.Body).toBe('[redacted]');
    expect(lines()[0]?.deep).toEqual({ a: [{ Content: '[redacted]' }] });
  });
});
