/**
 * EVERY assumption about the Telnyx API v2 lives in this file. Nothing here has been verified against the live
 * API: there is no account or API key yet. The tests exercise it with fake HTTP and self-signed events only.
 *
 * Assumptions, to be checked against a real account:
 *  A1  Base URL https://api.telnyx.com/v2, `Authorization: Bearer <API key>`, JSON bodies.
 *  A2  POST /messages {from, to, text, messaging_profile_id?} answers 2xx {data:{id}} when accepted. No
 *      idempotency key is assumed to exist.
 *  A3  GET /available_phone_numbers with filter[country_code]=US, filter[national_destination_code]=<area>,
 *      filter[features][]=sms, filter[limit]=<n> answers {data:[{phone_number,
 *      region_information:[{region_name}], cost_information:{monthly_cost, currency}}]}.
 *  A4  POST /number_orders {phone_numbers:[{phone_number}], messaging_profile_id?} answers
 *      {data:{id, status}} with status pending, success or failure. The number_order webhooks that would
 *      move a pending order to active are NOT handled.
 *  A5  Errors: 429 and 503 mean the request was not processed; other 4xx are refusals; other 5xx and
 *      timeouts leave the outcome unknown.
 *  A6  Webhooks are signed with Ed25519 over `<telnyx-timestamp>|<raw body>`; telnyx-signature-ed25519 is the
 *      base64 signature; the timestamp is Unix seconds; the account's public key is 32 raw bytes in base64.
 *  A7  Event envelope {data:{id, event_type, payload:{id, from:{phone_number}, to:[{phone_number, status}],
 *      text, parts, cost:{amount, currency}, errors:[{code}]}}}; data.id is unique per event and repeated on
 *      redelivery. data.occurred_at is the event time (ISO 8601).
 *  A8  Event types message.received, message.sent, message.finalized; recipient statuses queued, sending,
 *      sent, delivered, sending_failed, delivery_failed, delivery_unconfirmed.
 *  A9  The actual cost is reported on message.finalized (outbound) and message.received (inbound) as a
 *      decimal string.
 *  A10 A non-2xx answer to a webhook makes Telnyx deliver the event again later.
 *  A11 Telnyx's own opt-out auto-replies must be switched off on the messaging profile, or recipients get two
 *      confirmations.
 */
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import {
  ProviderError,
  type AvailableNumber,
  type Cost,
  type MessagingProvider,
  type ProviderEvent,
} from './provider';

export const TELNYX_API_BASE = 'https://api.telnyx.com/v2';
export const TELNYX_SIGNATURE_HEADER = 'telnyx-signature-ed25519';
export const TELNYX_TIMESTAMP_HEADER = 'telnyx-timestamp';
export const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

/** The DER prefix of an Ed25519 SubjectPublicKeyInfo: the raw 32-byte key follows. */
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** The public key object for a base64 raw Ed25519 key, or null when it is not one. */
export function telnyxPublicKey(base64: string): KeyObject | null {
  const raw = Buffer.from(base64, 'base64');
  if (!BASE64_RE.test(base64) || raw.length !== 32) return null;
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

export type SignatureResult = 'ok' | 'missing_headers' | 'stale_timestamp' | 'bad_signature';

export function verifyTelnyxSignature(input: {
  publicKey: KeyObject;
  signature: string | null;
  timestamp: string | null;
  rawBody: Buffer;
  nowMs: number;
}): SignatureResult {
  const { publicKey, signature, timestamp, rawBody, nowMs } = input;
  if (signature === null || timestamp === null || signature === '' || timestamp === '') {
    return 'missing_headers';
  }
  if (!/^\d{1,12}$/.test(timestamp)) return 'bad_signature';
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > WEBHOOK_TOLERANCE_SECONDS) {
    return 'stale_timestamp';
  }
  const bytes = Buffer.from(signature, 'base64');
  if (!BASE64_RE.test(signature) || bytes.length !== 64) return 'bad_signature';
  const signed = Buffer.concat([Buffer.from(`${timestamp}|`, 'utf8'), rawBody]);
  return verify(null, signed, publicKey, bytes) ? 'ok' : 'bad_signature';
}

/** A decimal money string as integer millionths, without floating point; null when it is not one. */
export function parseMicros(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,9})(?:\.(\d{1,12}))?$/.exec(value);
  if (match === null) return null;
  const fraction = (match[2] ?? '').padEnd(7, '0');
  // Rounded half up at the seventh decimal.
  return (
    Number(match[1]) * 1_000_000 + Number(fraction.slice(0, 6)) + (Number(fraction[6]) >= 5 ? 1 : 0)
  );
}

type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
const first = (value: unknown): Json => record(Array.isArray(value) ? value[0] : undefined);
/** A string the database can store (no NUL), or null. */
const str = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0')
    ? value
    : null;

function costOf(value: unknown): Cost | null {
  const cost = record(value);
  const amountMicros = parseMicros(cost.amount);
  const currency = str(cost.currency, 3);
  return amountMicros !== null && currency !== null && /^[A-Z]{3}$/.test(currency)
    ? { amountMicros, currency }
    : null;
}

const STATUS: Readonly<Record<string, 'sent' | 'delivered' | 'failed'>> = {
  sent: 'sent',
  delivered: 'delivered',
  sending_failed: 'failed',
  delivery_failed: 'failed',
  // The carrier gave no receipt: it stays "sent", never "delivered".
  delivery_unconfirmed: 'sent',
};

/** An ISO 8601 date-time, or null. */
function timeOf(value: unknown): Date | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? null : time;
}

/** Parse a verified webhook body. Null when it is not a Telnyx event envelope. */
export function parseTelnyxEvent(rawBody: Buffer): ProviderEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }
  const data = record(record(parsed).data);
  const eventId = str(data.id, 200);
  const eventType = str(data.event_type, 100);
  if (eventId === null || eventType === null) return null;
  const payload = record(data.payload);
  const providerMessageId = str(payload.id, 200);
  const from = str(record(payload.from).phone_number, 20);
  const recipient = first(payload.to);
  const segments =
    typeof payload.parts === 'number' && Number.isInteger(payload.parts) && payload.parts >= 0
      ? Math.min(payload.parts, 1000)
      : null;
  if (eventType === 'message.received') {
    const to = str(recipient.phone_number, 20);
    if (providerMessageId === null || from === null || to === null) return null;
    const text = typeof payload.text === 'string' ? payload.text.replaceAll('\0', '') : '';
    return {
      kind: 'inbound',
      eventId,
      eventType,
      providerMessageId,
      from,
      to,
      // A UTF-8 round trip replaces lone surrogates, which the database cannot store.
      text: Buffer.from(text, 'utf8').toString('utf8'),
      cost: costOf(payload.cost),
      segments,
    };
  }
  if (eventType === 'message.sent' || eventType === 'message.finalized') {
    if (providerMessageId === null) return null;
    const reported = str(recipient.status, 40) ?? '';
    const occurredAt = timeOf(data.occurred_at);
    return {
      kind: 'status',
      eventId,
      eventType,
      providerMessageId,
      from,
      status: STATUS[reported] ?? null,
      cost: eventType === 'message.finalized' ? costOf(payload.cost) : null,
      segments,
      errorCode: str(first(payload.errors).code, 100),
      ...(occurredAt === null ? {} : { occurredAt }),
    };
  }
  return { kind: 'other', eventId, eventType };
}

export interface TelnyxOptions {
  apiKey: string;
  messagingProfileId?: string | undefined;
  /** Injected by tests; the default is the global fetch. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Socket errors that prove the request never reached Telnyx. */
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

export class TelnyxProvider implements MessagingProvider {
  readonly name = 'telnyx' as const;
  readonly #options: TelnyxOptions;

  constructor(options: TelnyxOptions) {
    this.#options = options;
  }

  async #request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Json> {
    const doFetch = this.#options.fetch ?? fetch;
    let response: Response;
    try {
      response = await doFetch(`${TELNYX_API_BASE}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.#options.apiKey}`,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.#options.timeoutMs ?? 10_000),
      });
    } catch (cause) {
      const code = record(record(cause).cause).code;
      const notSent = typeof code === 'string' && NOT_SENT.has(code);
      throw new ProviderError(notSent ? 'retryable' : 'uncertain', 'provider_unreachable', {
        cause,
      });
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const { status } = response;
      const kind =
        status === 429 || status === 503 ? 'retryable' : status < 500 ? 'permanent' : 'uncertain';
      throw new ProviderError(kind, `provider_http_${status}`);
    }
    try {
      return record(await response.json());
    } catch (cause) {
      throw new ProviderError('uncertain', 'provider_bad_response', { cause });
    }
  }

  #profile(): Json {
    const id = this.#options.messagingProfileId;
    return id === undefined ? {} : { messaging_profile_id: id };
  }

  async sendMessage(message: {
    from: string;
    to: string;
    text: string;
  }): Promise<{ providerMessageId: string }> {
    const answer = await this.#request('POST', '/messages', { ...message, ...this.#profile() });
    const id = str(record(answer.data).id, 200);
    if (id === null) throw new ProviderError('uncertain', 'provider_bad_response');
    return { providerMessageId: id };
  }

  async searchNumbers(query: { areaCode: string; limit: number }): Promise<AvailableNumber[]> {
    const params = new URLSearchParams({
      'filter[country_code]': 'US',
      'filter[national_destination_code]': query.areaCode,
      'filter[features][]': 'sms',
      'filter[limit]': String(query.limit),
    });
    const answer = await this.#request('GET', `/available_phone_numbers?${params.toString()}`);
    const list = Array.isArray(answer.data) ? (answer.data as unknown[]) : [];
    return list.flatMap((entry) => {
      const e164 = str(record(entry).phone_number, 20);
      if (e164 === null) return [];
      const cost = record(record(entry).cost_information);
      const monthlyCost = costOf({ amount: cost.monthly_cost, currency: cost.currency });
      const region = str(first(record(entry).region_information).region_name, 100);
      return [{ e164, region, monthlyCost }];
    });
  }

  async orderNumber(e164: string): Promise<{ providerRef: string; status: 'active' | 'pending' }> {
    const answer = await this.#request('POST', '/number_orders', {
      phone_numbers: [{ phone_number: e164 }],
      ...this.#profile(),
    });
    const data = record(answer.data);
    const providerRef = str(data.id, 200);
    if (providerRef === null) throw new ProviderError('uncertain', 'provider_bad_response');
    if (data.status === 'failure') throw new ProviderError('permanent', 'number_order_failed');
    return { providerRef, status: data.status === 'success' ? 'active' : 'pending' };
  }
}
