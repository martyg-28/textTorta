import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ProviderError,
  SandboxProvider,
  TelnyxProvider,
  addSuppression,
  assignConversation,
  createDatabase,
  getConversation,
  ingestEvent,
  listConversations,
  listNumbers,
  listSuppressions,
  markConversationRead,
  orderNumber,
  relayOutbox,
  removeMember,
  removeSuppression,
  replyToConversation,
  usageSummary,
  type Actor,
  type Database,
  type Messaging,
  type MessagingProvider,
  type ProviderEvent,
} from '../src';
import { cleanupTestResources, type TenancyTestDatabase } from '../src/testing';
import {
  addMember,
  inTxAs,
  makeAgency,
  makeUser,
  newTenancyDb,
  tryQuery,
  withClient,
} from './helpers';

/** The value, which the test requires to exist. */
function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('expected a value');
  return value;
}

const dbs: TenancyTestDatabase[] = [];
let t: TenancyTestDatabase;
let db: Database;

beforeAll(async () => {
  ({ t, db } = await newTenancyDb(dbs));
});
afterAll(async () => {
  await db.close();
  await cleanupTestResources(dbs, []);
});

let serial = 1000;
const phone = (): string => `+1312${String(5550000 + serial++)}`;

const messaging = (provider: MessagingProvider, live: boolean): Messaging => ({
  provider,
  liveSendingEnabled: live,
  webhookKey: null,
});
const off = () => messaging(new SandboxProvider('test'), false);

const sql = async <R extends Record<string, unknown>>(
  text: string,
  values: unknown[] = [],
): Promise<R[]> => withClient(t.ownerUrl, async (c) => (await c.query<R>(text, values)).rows);

const approve = (agencyId: string, approved = true) =>
  sql(
    `insert into agency_messaging (agency_id, sending_approved) values ($1, $2)
     on conflict (agency_id) do update set sending_approved = excluded.sending_approved`,
    [agencyId, approved],
  );

const inbound = (
  from: string,
  to: string,
  text: string,
  extra: Partial<{ eventId: string; cost: { amountMicros: number; currency: string } }> = {},
): ProviderEvent => ({
  kind: 'inbound',
  eventId: extra.eventId ?? randomUUID(),
  eventType: 'message.received',
  providerMessageId: randomUUID(),
  from,
  to,
  text,
  cost: extra.cost ?? null,
  segments: 1,
});

const ingest = (event: ProviderEvent, live = false) =>
  ingestEvent(db, event, { providerName: 'sandbox', liveSendingEnabled: live });

interface Tenant {
  actor: Actor;
  number: string;
  contact: string;
  conversationId: string;
}

async function tenant(label: string): Promise<Tenant> {
  const { agencyId, owner } = await makeAgency(db, label);
  const actor = { userId: owner.userId, agencyId };
  const number = phone();
  await orderNumber(db, actor, off(), number);
  const contact = phone();
  expect(await ingest(inbound(contact, number, 'hello'))).toBe('applied');
  const [conversation] = await listConversations(db, actor);
  return { actor, number, contact, conversationId: must(conversation).id };
}

const thread = async (x: Tenant) => (await getConversation(db, x.actor, x.conversationId)).messages;
const outboxOf = (messageId: string) =>
  sql<{ status: string; attempts: number; last_error: string | null }>(
    'select status, attempts, last_error from outbox where message_id = $1',
    [messageId],
  );
const messageRow = async (id: string) =>
  (
    await sql<{ status: string; hold_reason: string | null; error_code: string | null }>(
      'select status, hold_reason, error_code from messages where id = $1',
      [id],
    )
  )[0];
/** Leave nothing due, so one test's queue does not leak into the next one's relay pass. */
const drain = () => sql(`update outbox set status = 'done' where status <> 'done'`);
const code = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { code?: string }) => e.code,
  );

describe('tenant isolation of messaging data', () => {
  let a: Tenant;
  let b: Tenant;
  beforeAll(async () => {
    a = await tenant('iso-a');
    b = await tenant('iso-b');
    await addSuppression(db, b.actor, '+13125559999');
    await ingest(
      inbound(b.contact, b.number, 'cost', { cost: { amountMicros: 4000, currency: 'USD' } }),
    );
  });

  it('services of agency A cannot read or write anything of agency B', async () => {
    expect((await listNumbers(db, a.actor)).map((n) => n.e164)).toEqual([a.number]);
    expect((await listConversations(db, a.actor)).map((c) => c.id)).toEqual([a.conversationId]);
    expect(await listSuppressions(db, a.actor)).toEqual([]);
    expect(await usageSummary(db, a.actor)).toEqual([]);
    const other = b.conversationId;
    expect(await code(getConversation(db, a.actor, other))).toBe('not_found');
    expect(await code(replyToConversation(db, a.actor, off(), other, 'x'))).toBe('not_found');
    expect(await code(assignConversation(db, a.actor, other, a.actor.userId))).toBe('not_found');
    expect(await code(markConversationRead(db, a.actor, other))).toBe('not_found');
    expect(await code(removeSuppression(db, a.actor, '+13125559999'))).toBe('not_found');
    expect(await code(assignConversation(db, a.actor, a.conversationId, b.actor.userId))).toBe(
      'not_found',
    );
    expect(await code(orderNumber(db, a.actor, off(), b.number))).toBe('number_taken');
    // And naming agency B as the context is refused outright.
    const forged = { userId: a.actor.userId, agencyId: b.actor.agencyId };
    expect(await code(listConversations(db, forged))).toBe('forbidden');
  });

  it('hand-written SQL as tt_app in agency A sees and changes nothing of agency B', async () => {
    await db.withTenant(a.actor.agencyId, a.actor.userId, async (c) => {
      for (const table of [
        'phone_numbers',
        'conversations',
        'messages',
        'suppressions',
        'usage_ledger',
        'agency_messaging',
      ]) {
        const { rows } = await c.query(`select 1 from ${table} where agency_id = $1`, [
          b.actor.agencyId,
        ]);
        expect(rows, table).toEqual([]);
      }
    });
    for (const statement of [
      "insert into suppressions (agency_id, phone_e164, source) values (gen_random_uuid(), '+13125550000', 'manual')",
      "update messages set body = 'x'",
      'delete from phone_numbers',
      'select 1 from outbox',
      'select 1 from message_events',
      'select * from system_outbox_claim(1, 1)',
    ]) {
      await expect(
        db.withTenant(a.actor.agencyId, a.actor.userId, (c) => c.query(statement)),
        statement,
      ).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('a row cannot be made to point into another agency', async () => {
    await expect(
      sql(
        `insert into messages (agency_id, conversation_id, direction, body, status)
         values ($1, $2, 'inbound', 'x', 'received')`,
        [a.actor.agencyId, b.conversationId],
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('every messaging table has row-level security enabled and forced', async () => {
    const rows = await sql<{ relname: string; ok: boolean }>(
      `select relname, relrowsecurity and relforcerowsecurity as ok from pg_class
        where relname in ('agency_messaging','phone_numbers','conversations','messages','message_events',
                          'suppressions','outbox','usage_ledger') and relkind = 'r'`,
    );
    expect(rows).toHaveLength(8);
    expect(rows.filter((r) => !r.ok)).toEqual([]);
  });
});

describe('messaging audit actions', () => {
  it('cannot be appended directly by a member, only written by the database functions', async () => {
    const { agencyId } = await makeAgency(db, 'audit-reserved');
    const member = await makeUser(db, 'audit-member');
    await addMember(t.ownerUrl, agencyId, member.userId, 'agent');
    await inTxAs(t.appUrl, agencyId, member.userId, async (c) => {
      for (const action of [
        'conversation.assigned',
        'suppression.added',
        'suppression.removed',
        'number.order_requested',
        'number.order_active',
        'messaging.help_text_changed',
        'contact.created',
      ]) {
        expect(await tryQuery(c, 'select app_audit_append($1)', [action]), action).toMatchObject({
          ok: false,
          code: 'TT001',
          message: 'reserved_audit_action',
        });
      }
    });
    expect(
      await sql('select 1 from audit_log where agency_id = $1 and action ~ $2', [
        agencyId,
        '^(conversation|suppression|number|messaging|contact)[.]',
      ]),
    ).toEqual([]);
  });
});

describe('opt-out keywords', () => {
  it('STOP words in any case and padding suppress; near misses do not', async () => {
    const x = await tenant('kw');
    const stops = [
      'STOP',
      'stop',
      '  Stop  ',
      'STOPALL',
      'unsubscribe',
      'Cancel\n',
      'END',
      '\tquit\r\n',
      'Stop.',
      'STOP!',
      '\u00a0stop\u200b',
    ];
    for (const text of stops) {
      const from = phone();
      await ingest(inbound(from, x.number, text));
      expect(
        (await listSuppressions(db, x.actor)).map((s) => s.phone),
        JSON.stringify(text),
      ).toContain(from);
    }
    for (const text of ['please stop', 'stop it', 'STOPPED', 'st op', 'ending', '']) {
      const from = phone();
      await ingest(inbound(from, x.number, text));
      expect(
        (await listSuppressions(db, x.actor)).map((s) => s.phone),
        JSON.stringify(text),
      ).not.toContain(from);
    }
  });

  it('STOP sends one confirmation, blocks every later send, and START lifts it', async () => {
    const x = await tenant('stop');
    await ingest(inbound(x.contact, x.number, ' stop '));
    await ingest(inbound(x.contact, x.number, 'STOP'));
    const confirmations = (await thread(x)).filter((m) => m.kind === 'optout_confirmation');
    expect(confirmations.map((m) => m.status)).toEqual(['held']);
    expect(await code(replyToConversation(db, x.actor, off(), x.conversationId, 'hi'))).toBe(
      'recipient_suppressed',
    );
    // The database refuses it too, not only the service.
    await expect(
      sql(
        `insert into messages (agency_id, conversation_id, direction, body, status)
         values ($1, $2, 'outbound', 'x', 'queued')`,
        [x.actor.agencyId, x.conversationId],
      ),
    ).rejects.toMatchObject({ message: 'recipient_suppressed' });
    // The recipient's own opt-out cannot be removed by the agency.
    expect(await code(removeSuppression(db, x.actor, x.contact))).toBe('opt_out_protected');
    // Another agency is unaffected.
    const other = await tenant('stop-other');
    await ingest(inbound(x.contact, other.number, 'hi'));
    const theirs = (await listConversations(db, other.actor)).find((c) => c.contact === x.contact);
    await expect(
      replyToConversation(db, other.actor, off(), must(theirs).id, 'hi'),
    ).resolves.toMatchObject({ status: 'held' });

    await ingest(inbound(x.contact, x.number, ' Start '));
    await expect(
      replyToConversation(db, x.actor, off(), x.conversationId, 'welcome back'),
    ).resolves.toMatchObject({ status: 'held' });
    await ingest(inbound(x.contact, x.number, 'stop'));
    await ingest(inbound(x.contact, x.number, 'UNSTOP'));
    expect(await listSuppressions(db, x.actor)).toEqual([]);
  });

  it('START does not lift an entry the agency added; the agency can', async () => {
    const x = await tenant('manual');
    await addSuppression(db, x.actor, x.contact);
    await ingest(inbound(x.contact, x.number, 'START'));
    expect(await listSuppressions(db, x.actor)).toMatchObject([{ source: 'manual' }]);
    await removeSuppression(db, x.actor, x.contact);
    expect(await listSuppressions(db, x.actor)).toEqual([]);
  });

  it('HELP replies with the agency help text, and not to a suppressed number', async () => {
    const x = await tenant('help');
    await ingest(inbound(x.contact, x.number, ' help '));
    await db.withTenant(x.actor.agencyId, x.actor.userId, (c) =>
      c.query('select app_messaging_set_help_text($1)', ['Call our office.']),
    );
    await ingest(inbound(x.contact, x.number, 'HELP'));
    const replies = (await thread(x)).filter((m) => m.kind === 'help_reply').map((m) => m.body);
    expect(replies).toEqual([
      'Agency help: for help, contact your agent. Reply STOP to unsubscribe.',
      'Call our office.',
    ]);
    await ingest(inbound(x.contact, x.number, 'STOP'));
    await ingest(inbound(x.contact, x.number, 'HELP'));
    expect((await thread(x)).filter((m) => m.kind === 'help_reply')).toHaveLength(2);
  });
});

describe('further opt-out words and confirmations', () => {
  const suppressed = async (x: Tenant) => (await listSuppressions(db, x.actor)).map((s) => s.phone);
  const confirmations = async (x: Tenant, kind: string) =>
    (await thread(x)).filter((m) => m.kind === kind);

  it('REVOKE, OPT OUT, OPTOUT, OPT-OUT and STOP ALL opt out, with the same normalisation', async () => {
    const x = await tenant('kw-more');
    for (const text of [
      'REVOKE',
      ' revoke.\n',
      'opt out',
      '\u00a0Opt\u00a0Out!\u200b',
      'opt  \u200b out',
      'OPTOUT',
      'optout.',
      'Opt-Out',
      '\topt-out!!',
      'stop all',
      'Stop \u00a0All.',
    ]) {
      const from = phone();
      await ingest(inbound(from, x.number, text));
      expect(await suppressed(x), JSON.stringify(text)).toContain(from);
    }
    for (const text of ['please opt out', 'opt outs', 'revoked', 'stop all of it', 'o pt out']) {
      const from = phone();
      await ingest(inbound(from, x.number, text));
      expect(await suppressed(x), JSON.stringify(text)).not.toContain(from);
    }
  });

  it('STOP from a manually suppressed number is confirmed once, and only once', async () => {
    const x = await tenant('stop-manual');
    await addSuppression(db, x.actor, x.contact);
    const stop = inbound(x.contact, x.number, 'STOP');
    expect(await ingest(stop)).toBe('applied');
    expect(await ingest(stop)).toBe('duplicate');
    await ingest(inbound(x.contact, x.number, 'STOP'));
    expect(await confirmations(x, 'optout_confirmation')).toHaveLength(1);
    expect(await listSuppressions(db, x.actor)).toMatchObject([{ source: 'keyword' }]);
  });

  it('START confirms the resubscription only when it lifts an opt-out, behind the gate', async () => {
    await drain();
    const x = await tenant('start-confirm');
    await ingest(inbound(x.contact, x.number, 'START'));
    expect(await confirmations(x, 'resubscribe_confirmation')).toEqual([]);
    await ingest(inbound(x.contact, x.number, 'STOP'));
    await ingest(inbound(x.contact, x.number, 'START'));
    await ingest(inbound(x.contact, x.number, 'START'));
    expect(await confirmations(x, 'resubscribe_confirmation')).toMatchObject([
      { status: 'held', holdReason: 'live_sending_disabled' },
    ]);
    await approve(x.actor.agencyId);
    await ingest(inbound(x.contact, x.number, 'STOP'), true);
    const provider = new SandboxProvider('test');
    await relayOutbox(db, provider, { liveSendingEnabled: true });
    await ingest(inbound(x.contact, x.number, 'UNSTOP'), true);
    await relayOutbox(db, provider, { liveSendingEnabled: true });
    expect(provider.sent.map((s) => s.text)).toEqual([
      expect.stringContaining('you are unsubscribed') as string,
      expect.stringContaining('you are resubscribed') as string,
    ]);
  });

  it('START does not confirm when the agency entry stays', async () => {
    const x = await tenant('start-manual');
    await addSuppression(db, x.actor, x.contact);
    await ingest(inbound(x.contact, x.number, 'START'));
    expect(await confirmations(x, 'resubscribe_confirmation')).toEqual([]);
  });
});

describe('a number still being ordered', () => {
  it('receives a STOP and suppresses, and nothing is sent or queued from it', async () => {
    const { agencyId, owner } = await makeAgency(db, 'ordering');
    const actor = { userId: owner.userId, agencyId };
    const number = phone();
    const provider = new SandboxProvider('test');
    const lost: MessagingProvider = {
      name: 'sandbox',
      searchNumbers: () => Promise.resolve([]),
      orderNumber: () => Promise.reject(new ProviderError('uncertain', 'timeout')),
      sendMessage: (m) => provider.sendMessage(m),
    };
    await expect(orderNumber(db, actor, messaging(lost, true), number)).rejects.toThrow();
    expect((await listNumbers(db, actor)).map((n) => n.status)).toEqual(['ordering']);
    await approve(agencyId);
    await drain();

    const from = phone();
    for (const text of ['hello', 'HELP', 'STOP']) {
      expect(await ingest(inbound(from, number, text), true)).toBe('applied');
    }
    expect((await listSuppressions(db, actor)).map((s) => s.phone)).toEqual([from]);
    expect(await ingest(inbound(from, number, 'START'), true)).toBe('applied');
    expect(await listSuppressions(db, actor)).toEqual([]);
    const id = must((await listConversations(db, actor))[0]).id;
    const { messages } = await getConversation(db, actor, id);
    expect(messages.map((m) => m.direction)).toEqual(['inbound', 'inbound', 'inbound', 'inbound']);
    expect(await code(replyToConversation(db, actor, messaging(provider, true), id, 'x'))).toBe(
      'not_found',
    );
    expect(await relayOutbox(db, provider, { liveSendingEnabled: true })).toMatchObject({
      claimed: 0,
    });
  });
});

describe('live-send gate', () => {
  function fakeTelnyx() {
    const bodies: string[] = [];
    const fetchFn: typeof fetch = (_url, init) => {
      bodies.push((JSON.parse(init?.body as string) as { text: string }).text);
      return Promise.resolve(Response.json({ data: { id: randomUUID() } }));
    };
    return { bodies, provider: new TelnyxProvider({ apiKey: 'k', fetch: fetchFn }) };
  }

  for (const [env, approved, holdReason] of [
    [false, false, 'live_sending_disabled'],
    [false, true, 'live_sending_disabled'],
    [true, false, 'agency_not_approved'],
    [true, true, null],
  ] as const) {
    it(`env ${env}, approved ${approved}: ${holdReason === null ? 'the provider is called' : 'held, nothing reaches the provider'}`, async () => {
      await drain();
      const x = await tenant(`gate-${env}-${approved}`);
      await approve(x.actor.agencyId, approved);
      const http = fakeTelnyx();
      const m = messaging(http.provider, env);
      const sent = await replyToConversation(db, x.actor, m, x.conversationId, 'the reply');
      expect(sent.holdReason).toBe(holdReason);
      await relayOutbox(db, http.provider, { liveSendingEnabled: env });
      expect(http.bodies).toEqual(holdReason === null ? ['the reply'] : []);
      expect(await messageRow(sent.id)).toMatchObject({
        status: holdReason === null ? 'sent' : 'held',
      });
    });
  }

  it('closing either half after queueing holds the message at relay time', async () => {
    for (const close of ['env', 'agency'] as const) {
      await drain();
      const x = await tenant(`gate-late-${close}`);
      await approve(x.actor.agencyId);
      const provider = new SandboxProvider('test');
      const sent = await replyToConversation(
        db,
        x.actor,
        messaging(provider, true),
        x.conversationId,
        'late',
      );
      if (close === 'agency') await approve(x.actor.agencyId, false);
      await relayOutbox(db, provider, { liveSendingEnabled: close !== 'env' });
      expect(provider.sent).toEqual([]);
      expect(await messageRow(sent.id)).toMatchObject({ status: 'held' });
    }
  });

  it('a STOP that arrives after queueing blocks the queued message; only the confirmation is sent', async () => {
    await drain();
    const x = await tenant('gate-stop');
    await approve(x.actor.agencyId);
    const provider = new SandboxProvider('test');
    const sent = await replyToConversation(
      db,
      x.actor,
      messaging(provider, true),
      x.conversationId,
      'too late',
    );
    await ingest(inbound(x.contact, x.number, 'STOP'), true);
    await relayOutbox(db, provider, { liveSendingEnabled: true });
    expect(provider.sent.map((s) => s.text)).toEqual([
      expect.stringContaining('you are unsubscribed') as string,
    ]);
    expect(await messageRow(sent.id)).toMatchObject({ status: 'blocked' });
  });
});

describe('transactional outbox', () => {
  async function queued(label: string, count = 1) {
    await drain();
    const x = await tenant(label);
    await approve(x.actor.agencyId);
    const provider = new SandboxProvider('test');
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      ids.push(
        (
          await replyToConversation(
            db,
            x.actor,
            messaging(provider, true),
            x.conversationId,
            `m${i}`,
          )
        ).id,
      );
    }
    return { x, provider, ids };
  }
  const claim = (lease = 120) =>
    withClient(
      t.systemUrl,
      async (c) =>
        (
          await c.query<{ o_id: string; o_token: string }>(
            'select * from system_outbox_claim(10, $1)',
            [lease],
          )
        ).rows,
    );
  const submit = (row: { o_id: string; o_token: string }) =>
    withClient(t.systemUrl, (c) =>
      c.query('select * from system_outbox_submit($1, $2, true)', [row.o_id, row.o_token]),
    );

  it('writes the message and its outbox row together', async () => {
    const { ids } = await queued('ob-atomic');
    expect(await outboxOf(must(ids[0]))).toMatchObject([{ status: 'pending', attempts: 0 }]);
  });

  it('a relay that dies after claiming loses nothing: the row is claimed again and sent once', async () => {
    const { provider, ids } = await queued('ob-crash-claim');
    expect(await claim()).toHaveLength(1);
    await relayOutbox(db, provider, { liveSendingEnabled: true });
    expect(provider.sent).toHaveLength(0);
    await relayOutbox(db, provider, { liveSendingEnabled: true, leaseSeconds: 0 });
    await relayOutbox(db, provider, { liveSendingEnabled: true, leaseSeconds: 0 });
    expect(provider.sent).toHaveLength(1);
    expect(await messageRow(must(ids[0]))).toMatchObject({ status: 'sent' });
  });

  it('a relay that dies during the provider call never causes a second send', async () => {
    const { provider, ids } = await queued('ob-crash-submit');
    const [row] = await claim();
    await submit(must(row));
    await relayOutbox(db, provider, { liveSendingEnabled: true, leaseSeconds: 0 });
    expect(provider.sent).toHaveLength(0);
    expect(await messageRow(must(ids[0]))).toMatchObject({ status: 'unknown' });
    expect(await outboxOf(must(ids[0]))).toMatchObject([
      { status: 'dead', last_error: 'lease_expired' },
    ]);
  });

  it('two concurrent relays never send the same message twice', async () => {
    const { x, ids } = await queued('ob-concurrent', 40);
    const sends: string[] = [];
    const slow: MessagingProvider = {
      name: 'sandbox',
      searchNumbers: () => Promise.resolve([]),
      orderNumber: () => Promise.reject(new Error('unused')),
      async sendMessage({ text }) {
        sends.push(text);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { providerMessageId: randomUUID() };
      },
    };
    const second = await createDatabase({
      DATABASE_URL: t.appUrl,
      DATABASE_URL_SYSTEM: t.systemUrl,
    });
    try {
      const run = async (handle: Database) => {
        let total = 0;
        for (;;) {
          const r = await relayOutbox(handle, slow, { liveSendingEnabled: true, batch: 3 });
          if (r.claimed === 0) return total;
          total += r.sent;
        }
      };
      const counts = await Promise.all([run(db), run(second)]);
      expect(must(counts[0]) + must(counts[1])).toBe(40);
      expect(counts[0]).toBeGreaterThan(0);
      expect(counts[1]).toBeGreaterThan(0);
    } finally {
      await second.close();
    }
    expect([...sends].sort()).toEqual(Array.from({ length: 40 }, (_, i) => `m${i}`).sort());
    expect((await thread(x)).filter((m) => m.status === 'sent')).toHaveLength(ids.length);
  });

  it('claim skips rows another transaction has locked', async () => {
    await queued('ob-skip');
    await withClient(t.systemUrl, async (holder) => {
      await holder.query('begin');
      expect((await holder.query('select * from system_outbox_claim(10, 120)')).rowCount).toBe(1);
      expect(await claim()).toHaveLength(0);
      await holder.query('rollback');
    });
    expect(await claim()).toHaveLength(1);
  });

  const failing = (kind: 'retryable' | 'permanent' | 'uncertain') => {
    const provider: MessagingProvider = {
      name: 'sandbox',
      searchNumbers: () => Promise.resolve([]),
      orderNumber: () => Promise.reject(new Error('unused')),
      sendMessage: () => Promise.reject(new ProviderError(kind, `boom_${kind}`)),
    };
    return provider;
  };

  it('retries with growing delays and goes dead after the maximum attempts', async () => {
    const { ids } = await queued('ob-retry');
    const delays: number[] = [];
    for (let attempt = 1; attempt <= 5; attempt++) {
      await relayOutbox(db, failing('retryable'), { liveSendingEnabled: true });
      expect(await outboxOf(must(ids[0]))).toMatchObject([
        { attempts: attempt, status: attempt < 5 ? 'pending' : 'dead' },
      ]);
      const [row] = await sql<{ s: number }>(
        'select extract(epoch from next_attempt_at - now())::float8 as s from outbox where message_id = $1',
        [ids[0]],
      );
      if (attempt < 5) delays.push(must(row).s);
      // Not due yet: nothing happens until the delay has passed.
      expect(await claim()).toHaveLength(0);
      await sql('update outbox set next_attempt_at = now() where message_id = $1', [ids[0]]);
    }
    expect([...delays].sort((p, q) => p - q)).toEqual(delays);
    expect(await messageRow(must(ids[0]))).toMatchObject({
      status: 'failed',
      error_code: 'boom_retryable',
    });
  });

  it('a STOP in flight while a send fails blocks the message instead of rolling the call back', async () => {
    const { x, ids } = await queued('ob-fail-race');
    const row = must((await claim())[0]);
    await submit(row);
    await withClient(t.systemUrl, async (stopper) => {
      await stopper.query('begin');
      await stopper.query(
        `select system_messaging_ingest_inbound('sandbox', $1, 'message.received', $2, $3, $4, 'STOP',
           null, null, 1, true, 'sandbox')`,
        [randomUUID(), randomUUID(), x.contact, x.number],
      );
      const failed = withClient(
        t.systemUrl,
        async (c) =>
          (
            await c.query<{ outcome: string }>(
              `select system_outbox_fail($1, $2, 'retry', 'boom') as outcome`,
              [row.o_id, row.o_token],
            )
          ).rows[0]?.outcome,
      );
      // Commit the STOP only once the failing call is waiting for it.
      await expect
        .poll(
          async () =>
            (
              await sql(
                `select 1 from pg_locks l join pg_database d on d.oid = l.database
                  where d.datname = current_database() and l.locktype = 'advisory' and not l.granted`,
              )
            ).length,
        )
        .toBe(1);
      await stopper.query('commit');
      expect(await failed).toBe('done');
    });
    expect(await messageRow(must(ids[0]))).toMatchObject({ status: 'blocked' });
    expect(await outboxOf(must(ids[0]))).toMatchObject([{ status: 'done' }]);
  });

  it('does not retry a refusal or an unknown outcome', async () => {
    for (const [kind, status] of [
      ['permanent', 'failed'],
      ['uncertain', 'unknown'],
    ] as const) {
      const { ids } = await queued(`ob-${kind}`);
      await relayOutbox(db, failing(kind), { liveSendingEnabled: true });
      expect(await outboxOf(must(ids[0]))).toMatchObject([{ status: 'dead', attempts: 1 }]);
      expect(await messageRow(must(ids[0]))).toMatchObject({ status });
    }
  });
});

describe('delivery reports and usage', () => {
  it('moves status forward only, records the actual cost once, and summarises it', async () => {
    await drain();
    const x = await tenant('usage');
    await approve(x.actor.agencyId);
    const provider = new SandboxProvider('test');
    const sent = await replyToConversation(
      db,
      x.actor,
      messaging(provider, true),
      x.conversationId,
      'priced',
    );
    const report = (
      providerMessageId: string,
      status: 'sent' | 'delivered' | 'failed',
      eventId: string = randomUUID(),
      amountMicros: number | null = null,
    ): ProviderEvent => ({
      kind: 'status',
      eventId,
      eventType: 'message.finalized',
      providerMessageId,
      from: x.number,
      status,
      cost: amountMicros === null ? null : { amountMicros, currency: 'USD' },
      segments: 2,
      errorCode: null,
    });
    // Reported before the relay has recorded the id: ask again.
    expect(await ingest(report('not-yet', 'delivered'))).toBe('retry');
    await relayOutbox(db, provider, { liveSendingEnabled: true });
    const [{ provider_message_id: pid }] = (await sql<{ provider_message_id: string }>(
      'select provider_message_id from messages where id = $1',
      [sent.id],
    )) as [{ provider_message_id: string }];
    const delivered = report(pid, 'delivered', 'ev-1', 8000);
    expect(await ingest(delivered)).toBe('applied');
    expect(await ingest(delivered)).toBe('duplicate');
    expect(await ingest(report(pid, 'sent'))).toBe('applied');
    expect(await ingest(report(pid, 'failed', randomUUID(), 9999))).toBe('applied');
    expect(await messageRow(sent.id)).toMatchObject({ status: 'delivered' });
    await ingest(
      inbound(x.contact, x.number, 'thanks', {
        cost: { amountMicros: 4000, currency: 'USD' },
      }),
    );
    expect(await usageSummary(db, x.actor)).toMatchObject([
      { entryType: 'sms_inbound', messages: 1, amountMicros: 4000, currency: 'USD' },
      { entryType: 'sms_outbound', messages: 1, segments: 2, amountMicros: 8000 },
    ]);
  });

  it('retries an unmatched report only while the event is recent', async () => {
    const x = await tenant('unmatched');
    const report = (occurredAt?: Date, from: string = x.number) =>
      ingest({
        kind: 'status',
        eventId: randomUUID(),
        eventType: 'message.finalized',
        providerMessageId: randomUUID(),
        from,
        status: 'delivered',
        cost: null,
        segments: 1,
        errorCode: null,
        ...(occurredAt === undefined ? {} : { occurredAt }),
      });
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    expect(await report()).toBe('retry');
    expect(await report(ago(9))).toBe('retry');
    expect(await report(ago(11))).toBe('unmatched');
    expect(await report(ago(-11))).toBe('unmatched');
    expect(await report(ago(11), phone())).toBe('ignored');
  });

  it('delivers the same inbound event once, even concurrently', async () => {
    const x = await tenant('idem');
    const event = inbound(x.contact, x.number, 'once', {
      eventId: 'ev-once',
      cost: { amountMicros: 1, currency: 'USD' },
    });
    const outcomes = await Promise.all([ingest(event), ingest(event), ingest(event)]);
    expect(outcomes.sort()).toEqual(['applied', 'duplicate', 'duplicate']);
    expect((await thread(x)).filter((m) => m.body === 'once')).toHaveLength(1);
    expect(await usageSummary(db, x.actor)).toMatchObject([{ messages: 1, amountMicros: 1 }]);
  });
});

describe('roles', () => {
  it('limits agents to reading, replying and taking their own conversations', async () => {
    const x = await tenant('roles');
    const agentUser = await makeUser(db, 'agent');
    await addMember(t.ownerUrl, x.actor.agencyId, agentUser.userId, 'agent');
    const agent = { userId: agentUser.userId, agencyId: x.actor.agencyId };
    expect(await code(orderNumber(db, agent, off(), phone()))).toBe('forbidden');
    expect(await code(usageSummary(db, agent))).toBe('forbidden');
    expect(await code(assignConversation(db, agent, x.conversationId, x.actor.userId))).toBe(
      'forbidden',
    );
    await addSuppression(db, agent, '(312) 555-0001');
    expect(await code(removeSuppression(db, agent, '+13125550001'))).toBe('forbidden');
    await assignConversation(db, agent, x.conversationId, agent.userId);
    await assignConversation(db, x.actor, x.conversationId, x.actor.userId);
    expect(await code(assignConversation(db, agent, x.conversationId, agent.userId))).toBe(
      'forbidden',
    );
    expect(await code(assignConversation(db, agent, x.conversationId, null))).toBe('forbidden');
    // The database holds the same line against hand-written SQL.
    await expect(
      db.withTenant(agent.agencyId, agent.userId, (c) =>
        c.query('select app_conversation_assign($1, $2)', [x.conversationId, agent.userId]),
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await assignConversation(db, x.actor, x.conversationId, agent.userId);
    await removeMember(db, x.actor, { targetUserId: agent.userId });
    expect((await listConversations(db, x.actor))[0]?.assignedTo).toBeNull();
  });
});
