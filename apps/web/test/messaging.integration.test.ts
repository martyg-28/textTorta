import { TelnyxProvider } from '@texttorta/core';
import { createWebhookSigner, inboundEvent, statusEvent } from '@texttorta/core/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeAgency, withClient } from '../../../packages/core/test/helpers';
import { GET as eventsGet } from '../app/api/agencies/[agencyId]/inbox/events/route';
import { GET as messagingGet } from '../app/api/agencies/[agencyId]/messaging/route';
import {
  GET as threadGet,
  POST as replyPost,
} from '../app/api/agencies/[agencyId]/conversations/[conversationId]/messages/route';
import { GET as conversationsGet } from '../app/api/agencies/[agencyId]/conversations/route';
import { GET as availableGet } from '../app/api/agencies/[agencyId]/numbers/available/route';
import {
  GET as numbersGet,
  POST as numbersPost,
} from '../app/api/agencies/[agencyId]/numbers/route';
import {
  DELETE as suppressionDelete,
  GET as suppressionsGet,
} from '../app/api/agencies/[agencyId]/suppressions/route';
import { GET as usageGet } from '../app/api/agencies/[agencyId]/usage/route';
import { POST as webhookPost } from '../app/api/webhooks/telnyx/route';
import { call, errorOf, startHarness, type ApiHarness } from './harness';

/** The value, which the test requires to exist. */
function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('expected a value');
  return value;
}

const signer = createWebhookSigner();
const CONTACT = '+13125559001';
let h: ApiHarness;

interface Tenant {
  agencyId: string;
  cookie: string;
  number: string;
}
let a: Tenant;
let b: Tenant;

/** Post to the webhook as the provider does: no cookie, no Origin. */
const deliver = (body: string, headers: Record<string, string> = signer.headers(body)) =>
  call(webhookPost, '/api/webhooks/telnyx', {
    method: 'POST',
    origin: null,
    rawBody: body,
    headers,
  });

const api = (
  who: Tenant,
  handler: unknown,
  path: string,
  options: { method?: string; body?: unknown; conversationId?: string; agencyId?: string } = {},
) => {
  const agencyId = options.agencyId ?? who.agencyId;
  return call(handler, `/api/agencies/${agencyId}/${path}`, {
    cookie: who.cookie,
    ...(options.method === undefined ? {} : { method: options.method }),
    ...(options.body === undefined ? {} : { body: options.body }),
    params: {
      agencyId,
      ...(options.conversationId === undefined ? {} : { conversationId: options.conversationId }),
    },
  });
};

async function tenant(label: string, number: string): Promise<Tenant> {
  const { agencyId, owner } = await makeAgency(h.db, label);
  const t = { agencyId, cookie: h.cookieFor(owner.userId), number };
  const ordered = await api(t, numbersPost, 'numbers', { method: 'POST', body: { number } });
  expect(ordered.status).toBe(201);
  return t;
}

const conversationsOf = async (t: Tenant) =>
  (
    (await api(t, conversationsGet, 'conversations')).json as {
      conversations: { id: string; contact: string; unreadCount: number }[];
    }
  ).conversations;

interface Thread {
  messages: { body: string; status: string; holdReason: string | null }[];
}
const threadOf = async (t: Tenant, id: string) =>
  (await api(t, threadGet, `conversations/${id}/messages`, { conversationId: id })).json as Thread;

beforeAll(async () => {
  h = await startHarness({
    env: { MESSAGING_PROVIDER: 'sandbox', TELNYX_PUBLIC_KEY: signer.publicKey },
  });
  a = await tenant('msg-a', '+13125550100');
  b = await tenant('msg-b', '+13125550101');
});
afterAll(async () => {
  await h.close();
});

describe('POST /api/webhooks/telnyx', () => {
  it('accepts a signed inbound message once; a redelivery changes nothing', async () => {
    const body = inboundEvent({
      from: CONTACT,
      to: a.number,
      text: 'first contact',
      eventId: 'web-1',
    });
    const first = await deliver(body);
    expect([first.status, first.json]).toEqual([200, { received: true, outcome: 'applied' }]);
    const again = await deliver(body);
    expect([again.status, again.json]).toEqual([200, { received: true, outcome: 'duplicate' }]);
    const [conversation] = await conversationsOf(a);
    expect(conversation).toMatchObject({ contact: CONTACT, unreadCount: 1 });
    expect((await threadOf(a, must(conversation).id)).messages).toHaveLength(1);
  });

  it('answers 401 for a bad signature, missing headers and a stale timestamp', async () => {
    const body = inboundEvent({ from: CONTACT, to: a.number, text: 'forged' });
    const now = Math.floor(Date.now() / 1000);
    for (const [label, headers] of [
      ['no headers', {}],
      ['other key', createWebhookSigner().headers(body)],
      ['signature of another body', signer.headers(`${body} `)],
      ['stale', signer.headers(body, now - 301)],
      ['from the future', signer.headers(body, now + 310)],
    ] as const) {
      const res = await deliver(body, headers);
      expect(res.status, label).toBe(401);
      expect(errorOf(res).code, label).toBe('invalid_signature');
    }
    const [conversation] = await conversationsOf(a);
    const bodies = (await threadOf(a, must(conversation).id)).messages.map((m) => m.body);
    expect(bodies).not.toContain('forged');
  });

  it('answers 413 above 256 KiB and reads bodies up to it', async () => {
    const big = 'x'.repeat(256 * 1024 + 1);
    expect((await deliver(big)).status).toBe(413);
    // Within the limit (and far above the 16 KiB of the JSON API) it reaches the parser.
    const padded = 'x'.repeat(200 * 1024);
    const res = await deliver(padded);
    expect([res.status, errorOf(res).code]).toEqual([400, 'invalid_input']);
  });

  it('acknowledges events for unknown numbers and types without storing anything', async () => {
    const res = await deliver(inboundEvent({ from: CONTACT, to: '+13125550199', text: 'nobody' }));
    expect([res.status, res.json]).toEqual([200, { received: true, outcome: 'ignored' }]);
    const other = JSON.stringify({ data: { id: 'x1', event_type: 'call.hangup', payload: {} } });
    expect((await deliver(other)).json).toEqual({ received: true, outcome: 'ignored' });
  });

  it('asks for a delivery report again when the message id is not recorded yet', async () => {
    const res = await deliver(
      statusEvent({ messageId: 'unknown-yet', from: a.number, to: CONTACT, status: 'delivered' }),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('5');
  });

  it('gives up on a delivery report that stays unmatched, and logs the provider message id', async () => {
    const report = (messageId: string, ageMinutes: number, from = a.number) =>
      deliver(
        statusEvent({
          messageId,
          from,
          to: CONTACT,
          status: 'delivered',
          occurredAt: new Date(Date.now() - ageMinutes * 60_000),
        }),
      );
    expect((await report('pm-recent', 9)).status).toBe(503);
    const late = await report('pm-gone-for-good', 11);
    expect([late.status, late.json]).toEqual([200, { received: true, outcome: 'ignored' }]);
    // Not from one of our numbers: ignored without a warning.
    expect((await report('pm-not-ours', 11, '+13125550199')).status).toBe(200);
    const warnings = h.logs.filter((line) => JSON.stringify(line).includes('matched no message'));
    expect(warnings).toHaveLength(1);
    expect(JSON.stringify(warnings)).toContain('pm-gone-for-good');
  });

  it('never logs a phone number or a message body', () => {
    const text = JSON.stringify(h.logs);
    for (const secret of [CONTACT, a.number, 'first contact', 'forged']) {
      expect(text).not.toContain(secret);
    }
  });
});

describe('tenant isolation through the API', () => {
  it('agency B gets 403 on every messaging route of agency A, and 404 for its ids under its own', async () => {
    const [mine] = await conversationsOf(a);
    const id = must(mine).id;
    for (const [handler, path, options] of [
      [numbersGet, 'numbers', {}],
      [conversationsGet, 'conversations', {}],
      [threadGet, `conversations/${id}/messages`, { conversationId: id }],
      [
        replyPost,
        `conversations/${id}/messages`,
        { conversationId: id, method: 'POST', body: { body: 'intrude' } },
      ],
      [suppressionsGet, 'suppressions', {}],
      [suppressionDelete, 'suppressions', { method: 'DELETE', body: { phone: CONTACT } }],
      [usageGet, 'usage', {}],
      [messagingGet, 'messaging', {}],
      [eventsGet, 'inbox/events', {}],
    ] as const) {
      const res = await api(b, handler, path, { ...options, agencyId: a.agencyId });
      expect(res.status, path).toBe(403);
    }
    expect((await api(b, threadGet, 'x', { conversationId: id })).status).toBe(404);
    const reply = await api(b, replyPost, 'x', {
      conversationId: id,
      method: 'POST',
      body: { body: 'intrude' },
    });
    expect(reply.status).toBe(404);
    expect(await conversationsOf(b)).toEqual([]);
    const numbers = (await api(b, numbersGet, 'numbers')).json as { numbers: { e164: string }[] };
    expect(numbers.numbers.map((n) => n.e164)).toEqual([b.number]);
  });

  it('a number another agency owns cannot be ordered', async () => {
    const res = await api(b, numbersPost, 'numbers', {
      method: 'POST',
      body: { number: a.number },
    });
    expect([res.status, errorOf(res).code]).toEqual([409, 'number_taken']);
  });
});

describe('numbers, replies and the gate', () => {
  it('searches numbers in an area code', async () => {
    const res = await api(a, availableGet, 'numbers/available?areaCode=312');
    expect(res.status).toBe(200);
    expect((res.json as { numbers: unknown[] }).numbers).toHaveLength(10);
    expect((await api(a, availableGet, 'numbers/available?areaCode=3')).status).toBe(400);
  });

  it('holds replies while the gate is closed and calls the provider only when both halves are open', async () => {
    const [conversation] = await conversationsOf(a);
    const id = must(conversation).id;
    const calls: string[] = [];
    const fetchFn: typeof fetch = (url) => {
      calls.push(url as string);
      return Promise.resolve(Response.json({ data: { id: 'p1' } }));
    };
    const original = h.app.messaging;
    const telnyx = new TelnyxProvider({ apiKey: 'k', fetch: fetchFn });
    const reply = async () =>
      (
        await api(a, replyPost, `conversations/${id}/messages`, {
          conversationId: id,
          method: 'POST',
          body: { body: 'gated' },
        })
      ).json as { message: { status: string; holdReason: string | null } };
    try {
      h.app.messaging = { ...original, provider: telnyx };
      expect((await reply()).message).toMatchObject({
        status: 'held',
        holdReason: 'live_sending_disabled',
      });
      h.app.messaging = { ...original, provider: telnyx, liveSendingEnabled: true };
      expect((await reply()).message).toMatchObject({
        status: 'held',
        holdReason: 'agency_not_approved',
      });
      await withClient(h.t.ownerUrl, (c) =>
        c.query('insert into agency_messaging (agency_id, sending_approved) values ($1, true)', [
          a.agencyId,
        ]),
      );
      expect((await reply()).message).toMatchObject({ status: 'queued', holdReason: null });
      // The web request only queues; sending is the worker's relay.
      expect(calls).toEqual([]);
    } finally {
      h.app.messaging = original;
    }
  });

  it('refuses a reply to a number that texted STOP with 409', async () => {
    await deliver(inboundEvent({ from: CONTACT, to: a.number, text: ' Stop ' }));
    const [conversation] = await conversationsOf(a);
    const res = await api(a, replyPost, 'x', {
      conversationId: must(conversation).id,
      method: 'POST',
      body: { body: 'hello?' },
    });
    expect([res.status, errorOf(res).code]).toEqual([409, 'recipient_suppressed']);
    const removal = await api(a, suppressionDelete, 'suppressions', {
      method: 'DELETE',
      body: { phone: CONTACT },
    });
    expect([removal.status, errorOf(removal).code]).toEqual([409, 'opt_out_protected']);
  });
});

describe('live inbox stream', () => {
  it('sends ready, then a change event when a message arrives', async () => {
    const abort = new AbortController();
    const res = await eventsGet(
      new Request(`${h.baseUrl}/api/agencies/${a.agencyId}/inbox/events`, {
        headers: { Cookie: a.cookie },
        signal: abort.signal,
      }),
      { params: Promise.resolve({ agencyId: a.agencyId }) },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = must(res.body).getReader();
    const decoder = new TextDecoder();
    let seen = '';
    const until = async (marker: string) => {
      while (!seen.includes(marker)) {
        const { value, done } = await reader.read();
        if (done) throw new Error('the stream ended');
        seen += decoder.decode(value);
      }
    };
    try {
      await until('event: ready');
      await deliver(inboundEvent({ from: '+13125559002', to: a.number, text: 'live' }));
      await until('event: change');
      expect(seen).not.toContain('live\n');
      expect(seen).not.toContain('+13125559002');
    } finally {
      abort.abort();
      await reader.cancel();
    }
  });
});
