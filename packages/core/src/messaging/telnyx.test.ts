import { describe, expect, it } from 'vitest';
import { createWebhookSigner, inboundEvent, statusEvent } from '../testing/telnyx';
import { loadMessaging } from './config';
import { isProviderError } from './provider';
import { SandboxProvider } from './sandbox';
import {
  TelnyxProvider,
  parseMicros,
  parseTelnyxEvent,
  telnyxPublicKey,
  verifyTelnyxSignature,
} from './telnyx';

/** The value, which the test requires to exist. */
function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('expected a value');
  return value;
}

const signer = createWebhookSigner();
const publicKey = must(telnyxPublicKey(signer.publicKey));
const now = 1_800_000_000;
const check = (headers: Record<string, string>, body: string, nowSeconds = now) =>
  verifyTelnyxSignature({
    publicKey,
    signature: headers['telnyx-signature-ed25519'] ?? null,
    timestamp: headers['telnyx-timestamp'] ?? null,
    rawBody: Buffer.from(body),
    nowMs: nowSeconds * 1000,
  });

describe('Telnyx webhook signature', () => {
  const body = '{"data":{}}';

  it('accepts a valid signature within five minutes either way', () => {
    for (const skew of [0, 300, -300]) {
      expect(check(signer.headers(body, now + skew), body)).toBe('ok');
    }
  });

  it('rejects stale, missing, altered and foreign signatures', () => {
    expect(check(signer.headers(body, now - 301), body)).toBe('stale_timestamp');
    expect(check(signer.headers(body, now + 301), body)).toBe('stale_timestamp');
    expect(check({}, body)).toBe('missing_headers');
    expect(check({ 'telnyx-timestamp': String(now) }, body)).toBe('missing_headers');
    expect(check(signer.headers(body, now), `${body} `)).toBe('bad_signature');
    expect(check(createWebhookSigner().headers(body, now), body)).toBe('bad_signature');
    const moved = { ...signer.headers(body, now), 'telnyx-timestamp': String(now + 1) };
    expect(check(moved, body)).toBe('bad_signature');
  });
});

describe('Telnyx event parsing', () => {
  it('reads money without floating point', () => {
    expect(parseMicros('0.0040')).toBe(4000);
    expect(parseMicros('12')).toBe(12_000_000);
    expect(parseMicros('0.0000005')).toBe(1);
    for (const bad of ['', '-1', '1e3', 'abc', 4]) expect(parseMicros(bad)).toBeNull();
  });

  it('reads an inbound message and strips what the database cannot store', () => {
    const event = parseTelnyxEvent(
      Buffer.from(
        inboundEvent({ from: '+13125550101', to: '+13125550100', text: 'a\0b', eventId: 'e1' }),
      ),
    );
    expect(event).toMatchObject({ kind: 'inbound', eventId: 'e1', text: 'ab' });
  });

  it('maps statuses, never treating an unconfirmed delivery as delivered', () => {
    const status = (value: string) => {
      const event = parseTelnyxEvent(
        Buffer.from(
          statusEvent({ messageId: 'm', from: '+13125550100', to: '+13125550101', status: value }),
        ),
      );
      return event?.kind === 'status' ? event.status : 'not a status event';
    };
    expect(status('delivered')).toBe('delivered');
    expect(status('delivery_failed')).toBe('failed');
    expect(status('sending_failed')).toBe('failed');
    expect(status('delivery_unconfirmed')).toBe('sent');
    expect(status('queued')).toBeNull();
  });

  it("reads a delivery report's event time, and leaves out one that is not a date", () => {
    const report = statusEvent({
      messageId: 'm',
      from: '+13125550100',
      to: '+13125550101',
      status: 'delivered',
      occurredAt: new Date('2026-01-02T03:04:05.000Z'),
    });
    expect(parseTelnyxEvent(Buffer.from(report))).toMatchObject({
      occurredAt: new Date('2026-01-02T03:04:05.000Z'),
    });
    for (const bad of ['yesterday', '2026-99-99T00:00:00Z']) {
      const event = parseTelnyxEvent(Buffer.from(report.replace('2026-01-02T03:04:05.000Z', bad)));
      expect(event, bad).toMatchObject({ kind: 'status' });
      expect(event, bad).not.toHaveProperty('occurredAt');
    }
  });

  it('refuses a body that is not an event envelope', () => {
    for (const bad of ['', 'x', '[]', '{}', '{"data":{"id":"a"}}']) {
      expect(parseTelnyxEvent(Buffer.from(bad))).toBeNull();
    }
  });
});

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function fakeHttp(status: number, answer: unknown) {
  const seen: Seen[] = [];
  const fetchFn: typeof fetch = (url, init) => {
    seen.push({
      url: url as string,
      method: init?.method ?? 'GET',
      headers: init?.headers as Record<string, string>,
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    });
    return Promise.resolve(Response.json(answer, { status }));
  };
  return { seen, fetch: fetchFn };
}

const provider = (fetchFn: typeof fetch) =>
  new TelnyxProvider({ apiKey: 'k', messagingProfileId: 'profile', fetch: fetchFn });
const message = { from: '+13125550100', to: '+13125550101', text: 'hi' };
const failure = async (promise: Promise<unknown>) => {
  const error: unknown = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  return isProviderError(error) ? `${error.kind}:${error.code}` : error;
};

describe('TelnyxProvider against fake HTTP', () => {
  it('sends a message', async () => {
    const http = fakeHttp(200, { data: { id: 'msg-1' } });
    await expect(provider(http.fetch).sendMessage(message)).resolves.toEqual({
      providerMessageId: 'msg-1',
    });
    expect(http.seen).toEqual([
      {
        url: 'https://api.telnyx.com/v2/messages',
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer k' }) as never,
        body: { ...message, messaging_profile_id: 'profile' },
      },
    ]);
  });

  it('classifies failures: only certainly-unprocessed ones are retryable', async () => {
    for (const [status, expected] of [
      [429, 'retryable:provider_http_429'],
      [503, 'retryable:provider_http_503'],
      [400, 'permanent:provider_http_400'],
      [500, 'uncertain:provider_http_500'],
      [200, 'uncertain:provider_bad_response'],
    ] as const) {
      expect(await failure(provider(fakeHttp(status, {}).fetch).sendMessage(message))).toBe(
        expected,
      );
    }
    const refused: typeof fetch = () =>
      Promise.reject(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }));
    expect(await failure(provider(refused).sendMessage(message))).toBe(
      'retryable:provider_unreachable',
    );
    const reset: typeof fetch = () =>
      Promise.reject(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }));
    expect(await failure(provider(reset).sendMessage(message))).toBe(
      'uncertain:provider_unreachable',
    );
  });

  it('searches and orders numbers', async () => {
    const search = fakeHttp(200, {
      data: [
        {
          phone_number: '+13125550142',
          region_information: [{ region_name: 'IL' }],
          cost_information: { monthly_cost: '1.00', currency: 'USD' },
        },
      ],
    });
    await expect(
      provider(search.fetch).searchNumbers({ areaCode: '312', limit: 5 }),
    ).resolves.toEqual([
      {
        e164: '+13125550142',
        region: 'IL',
        monthlyCost: { amountMicros: 1_000_000, currency: 'USD' },
      },
    ]);
    const url = new URL(must(search.seen[0]).url);
    expect(url.pathname).toBe('/v2/available_phone_numbers');
    expect(url.searchParams.get('filter[national_destination_code]')).toBe('312');

    const order = fakeHttp(200, { data: { id: 'o1', status: 'pending' } });
    await expect(provider(order.fetch).orderNumber('+13125550142')).resolves.toEqual({
      providerRef: 'o1',
      status: 'pending',
    });
    const failed = fakeHttp(200, { data: { id: 'o2', status: 'failure' } });
    expect(await failure(provider(failed.fetch).orderNumber('+13125550142'))).toBe(
      'permanent:number_order_failed',
    );
  });
});

describe('messaging configuration', () => {
  it('is off by default: no provider, live sending disabled, no webhook key', () => {
    expect(loadMessaging({})).toEqual({
      provider: null,
      liveSendingEnabled: false,
      webhookKey: null,
    });
  });

  it('refuses the sandbox provider when TT_ENV=production', () => {
    expect(() => loadMessaging({ TT_ENV: 'production', MESSAGING_PROVIDER: 'sandbox' })).toThrow(
      /sandbox provider is not allowed/,
    );
    expect(() => new SandboxProvider('production')).toThrow(/not allowed/);
    expect(loadMessaging({ TT_ENV: 'test', MESSAGING_PROVIDER: 'sandbox' }).provider?.name).toBe(
      'sandbox',
    );
  });

  it('requires the Telnyx key and public key, and a provider before live sending', () => {
    expect(() => loadMessaging({ MESSAGING_PROVIDER: 'telnyx' })).toThrow(/TELNYX_API_KEY/);
    expect(() => loadMessaging({ LIVE_SENDING_ENABLED: 'true' })).toThrow(/LIVE_SENDING_ENABLED/);
    expect(() => loadMessaging({ LIVE_SENDING_ENABLED: '1' })).toThrow(/LIVE_SENDING_ENABLED/);
    expect(() => loadMessaging({ TELNYX_PUBLIC_KEY: 'short' })).toThrow(/TELNYX_PUBLIC_KEY/);
    expect(
      loadMessaging({
        TT_ENV: 'production',
        MESSAGING_PROVIDER: 'telnyx',
        TELNYX_API_KEY: 'k',
        TELNYX_PUBLIC_KEY: signer.publicKey,
      }).liveSendingEnabled,
    ).toBe(false);
  });
});
