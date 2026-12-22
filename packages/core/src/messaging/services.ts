/**
 * Tenant-scoped messaging operations. Reads run under row-level security and filter by agency; writes go
 * through the app_* functions of migration 0031, which re-check membership and role. The role checks here are
 * the first line of defence.
 */
import { DomainError, isUuid } from '../db';
import type { Database, TenantClient } from '../db';
import { can, type Action } from '../rbac';
import type { Actor } from '../services';
import { hasNoBidiControls, isCleanText } from '../text';
import type { Messaging } from './config';
import { isProviderError, type AvailableNumber } from './provider';

export const MESSAGE_MAX_LENGTH = 1600;

export type HoldReason = 'live_sending_disabled' | 'agency_not_approved';

export interface PhoneNumberRow {
  id: string;
  e164: string;
  provider: 'telnyx' | 'sandbox';
  status: 'ordering' | 'pending' | 'active' | 'failed';
  createdAt: Date;
}

export interface ConversationRow {
  id: string;
  contact: string;
  number: string;
  assignedTo: string | null;
  assignedEmail: string | null;
  unreadCount: number;
  lastMessageAt: Date;
  lastMessage: string;
  optedOut: boolean;
}

export interface MessageRow {
  id: string;
  direction: 'inbound' | 'outbound';
  kind: 'user' | 'optout_confirmation' | 'resubscribe_confirmation' | 'help_reply';
  body: string;
  status: string;
  holdReason: HoldReason | null;
  provider: 'telnyx' | 'sandbox' | null;
  createdAt: Date;
}

export interface SuppressionRow {
  phone: string;
  source: 'keyword' | 'manual';
  createdAt: Date;
}

export interface UsageLine {
  month: string;
  entryType: 'sms_outbound' | 'sms_inbound';
  currency: string;
  messages: number;
  segments: number;
  amountMicros: number;
}

export interface Gate {
  liveSendingEnabled: boolean;
  sendingApproved: boolean;
  /** Why outbound messages are held, or null when they are handed to the provider. */
  holdReason: HoldReason | null;
  provider: 'telnyx' | 'sandbox' | null;
  helpText: string | null;
}

const uuid = (value: unknown): string => {
  if (!isUuid(value)) throw new DomainError('invalid_input');
  return value.toLowerCase();
};

function allow(client: TenantClient, action: Action): void {
  if (client.role === null || !can(client.role, action)) throw new DomainError('forbidden');
}

const inAgency = <T>(
  db: Database,
  actor: Actor,
  fn: (client: TenantClient) => Promise<T>,
): Promise<T> => db.withTenant(uuid(actor.agencyId), uuid(actor.userId), fn);

/**
 * Wider than contacts' `normalizePhone` (../phone) on purpose: a STOP or a suppression may come from any
 * E.164 number, not only a North American one.
 * E.164 from what a person types: punctuation and spaces are dropped, ten digits are read as a US number.
 * Throws invalid_input otherwise.
 */
export function normalizeRecipient(value: string): string {
  const compact = value.replace(/[\s().-]/g, '');
  const e164 = /^[2-9]\d{9}$/.test(compact) ? `+1${compact}` : compact;
  if (!/^\+[1-9]\d{7,14}$/.test(e164)) throw new DomainError('invalid_input');
  return e164;
}

export async function getGate(db: Database, actor: Actor, messaging: Messaging): Promise<Gate> {
  return inAgency(db, actor, async (client) => {
    const { rows } = await client.query<{ sending_approved: boolean; help_text: string | null }>(
      'select sending_approved, help_text from agency_messaging where agency_id = $1',
      [client.agencyId],
    );
    const sendingApproved = rows[0]?.sending_approved === true;
    return {
      liveSendingEnabled: messaging.liveSendingEnabled,
      sendingApproved,
      holdReason: !messaging.liveSendingEnabled
        ? 'live_sending_disabled'
        : sendingApproved
          ? null
          : 'agency_not_approved',
      provider: messaging.provider?.name ?? null,
      helpText: rows[0]?.help_text ?? null,
    };
  });
}

export async function setHelpText(db: Database, actor: Actor, helpText: string): Promise<void> {
  if (!isCleanText(helpText) || !hasNoBidiControls(helpText))
    throw new DomainError('invalid_input');
  await inAgency(db, actor, async (client) => {
    allow(client, 'agency.update');
    await client.query('select app_messaging_set_help_text($1)', [helpText]);
  });
}

export async function listNumbers(db: Database, actor: Actor): Promise<PhoneNumberRow[]> {
  return inAgency(db, actor, async (client) => {
    const { rows } = await client.query<{
      id: string;
      e164: string;
      provider: PhoneNumberRow['provider'];
      status: PhoneNumberRow['status'];
      created_at: Date;
    }>(
      `select id, e164, provider, status, created_at from phone_numbers
        where agency_id = $1 order by created_at, id`,
      [client.agencyId],
    );
    return rows.map((r) => ({
      id: r.id,
      e164: r.e164,
      provider: r.provider,
      status: r.status,
      createdAt: r.created_at,
    }));
  });
}

export async function searchNumbers(
  db: Database,
  actor: Actor,
  messaging: Messaging,
  areaCode: string,
): Promise<AvailableNumber[] | null> {
  if (!/^[2-9]\d{2}$/.test(areaCode)) throw new DomainError('invalid_input');
  await inAgency(db, actor, async (client) => allow(client, 'number.provision'));
  // Outside the transaction: no database connection is held across a provider call.
  return (await messaging.provider?.searchNumbers({ areaCode, limit: 10 })) ?? null;
}

/**
 * Order a number: reserve it, ask the provider, record the outcome. When the outcome is unknown (timeout) the
 * reservation stays `ordering`, so the same number cannot be bought twice; an operator resolves it.
 */
export async function orderNumber(
  db: Database,
  actor: Actor,
  messaging: Messaging,
  e164: string,
): Promise<{ id: string; status: 'active' | 'pending' } | null> {
  const { provider } = messaging;
  if (!/^\+1[2-9]\d{9}$/.test(e164)) throw new DomainError('invalid_input');
  const id = await inAgency(db, actor, async (client) => {
    allow(client, 'number.provision');
    if (provider === null) return null;
    const { rows } = await client.query<{ id: string }>('select app_number_reserve($1, $2) as id', [
      e164,
      provider.name,
    ]);
    return rows[0]?.id ?? null;
  });
  if (provider === null || id === null) return null;
  const complete = (status: string, ref: string | null): Promise<void> =>
    inAgency(db, actor, async (client) => {
      await client.query('select app_number_complete($1, $2, $3)', [id, status, ref]);
    });
  let order: { providerRef: string; status: 'active' | 'pending' };
  try {
    order = await provider.orderNumber(e164);
  } catch (error) {
    if (isProviderError(error) && error.kind !== 'uncertain') await complete('failed', null);
    throw error;
  }
  await complete(order.status, order.providerRef);
  return { id, status: order.status };
}

const CONVERSATION_SELECT = `
  select c.id, c.contact_e164, n.e164, c.assigned_to, u.email, c.unread_count, c.last_message_at,
         coalesce(left(m.body, 160), '') as last_message,
         exists (select 1 from suppressions s
                  where s.agency_id = c.agency_id and s.phone_e164 = c.contact_e164) as opted_out
    from conversations c
    join phone_numbers n on n.agency_id = c.agency_id and n.id = c.phone_number_id
    left join users u on u.id = c.assigned_to
    left join lateral (select body from messages x
                        where x.agency_id = c.agency_id and x.conversation_id = c.id
                        order by x.created_at desc, x.id desc limit 1) m on true
   where c.agency_id = $1`;

interface ConversationDbRow {
  id: string;
  contact_e164: string;
  e164: string;
  assigned_to: string | null;
  email: string | null;
  unread_count: number;
  last_message_at: Date;
  last_message: string;
  opted_out: boolean;
}

const toConversation = (r: ConversationDbRow): ConversationRow => ({
  id: r.id,
  contact: r.contact_e164,
  number: r.e164,
  assignedTo: r.assigned_to,
  assignedEmail: r.email,
  unreadCount: r.unread_count,
  lastMessageAt: r.last_message_at,
  lastMessage: r.last_message,
  optedOut: r.opted_out,
});

/** The 100 most recently active conversations of the agency (every member sees the shared inbox). */
export async function listConversations(db: Database, actor: Actor): Promise<ConversationRow[]> {
  return inAgency(db, actor, async (client) => {
    const { rows } = await client.query<ConversationDbRow>(
      `${CONVERSATION_SELECT} order by c.last_message_at desc, c.id limit 100`,
      [client.agencyId],
    );
    return rows.map(toConversation);
  });
}

/** One conversation with its 500 newest messages, oldest first. */
export async function getConversation(
  db: Database,
  actor: Actor,
  conversationId: string,
): Promise<{ conversation: ConversationRow; messages: MessageRow[] }> {
  const id = uuid(conversationId);
  return inAgency(db, actor, async (client) => {
    const found = await client.query<ConversationDbRow>(`${CONVERSATION_SELECT} and c.id = $2`, [
      client.agencyId,
      id,
    ]);
    const conversation = found.rows[0];
    if (conversation === undefined) throw new DomainError('not_found');
    const { rows } = await client.query<{
      id: string;
      direction: MessageRow['direction'];
      kind: MessageRow['kind'];
      body: string;
      status: string;
      hold_reason: HoldReason | null;
      provider: MessageRow['provider'];
      created_at: Date;
    }>(
      `select * from (
         select id, direction, kind, body, status, hold_reason, provider, created_at from messages
          where agency_id = $1 and conversation_id = $2 order by created_at desc, id desc limit 500
       ) newest order by created_at, id`,
      [client.agencyId, id],
    );
    return {
      conversation: toConversation(conversation),
      messages: rows.map((r) => ({
        id: r.id,
        direction: r.direction,
        kind: r.kind,
        body: r.body,
        status: r.status,
        holdReason: r.hold_reason,
        provider: r.provider,
        createdAt: r.created_at,
      })),
    };
  });
}

/** Queue (or hold) a reply: the message and its outbox row are written in one transaction. */
export async function replyToConversation(
  db: Database,
  actor: Actor,
  messaging: Messaging,
  conversationId: string,
  body: string,
): Promise<{ id: string; status: 'queued' | 'held'; holdReason: HoldReason | null }> {
  const id = uuid(conversationId);
  if (!isCleanText(body) || body.trim() === '' || [...body].length > MESSAGE_MAX_LENGTH) {
    throw new DomainError('invalid_input');
  }
  return inAgency(db, actor, async (client) => {
    allow(client, 'conversation.reply');
    const { rows } = await client.query<{
      o_message_id: string;
      o_status: 'queued' | 'held';
      o_hold_reason: HoldReason | null;
    }>('select * from app_message_reply($1, $2, $3, $4)', [
      id,
      body,
      messaging.liveSendingEnabled,
      messaging.provider?.name ?? null,
    ]);
    const row = rows[0];
    if (row === undefined) throw new Error('app_message_reply returned no row');
    return { id: row.o_message_id, status: row.o_status, holdReason: row.o_hold_reason };
  });
}

export async function assignConversation(
  db: Database,
  actor: Actor,
  conversationId: string,
  assigneeUserId: string | null,
): Promise<void> {
  const id = uuid(conversationId);
  const assignee = assigneeUserId === null ? null : uuid(assigneeUserId);
  await inAgency(db, actor, async (client) => {
    allow(client, 'conversation.assign_self');
    await client.query('select app_conversation_assign($1, $2)', [id, assignee]);
  });
}

export async function markConversationRead(
  db: Database,
  actor: Actor,
  conversationId: string,
): Promise<void> {
  const id = uuid(conversationId);
  await inAgency(db, actor, async (client) => {
    await client.query('select app_conversation_mark_read($1)', [id]);
  });
}

export async function listSuppressions(db: Database, actor: Actor): Promise<SuppressionRow[]> {
  return inAgency(db, actor, async (client) => {
    const { rows } = await client.query<{
      phone_e164: string;
      source: SuppressionRow['source'];
      created_at: Date;
    }>(
      `select phone_e164, source, created_at from suppressions
        where agency_id = $1 order by created_at desc, phone_e164 limit 1000`,
      [client.agencyId],
    );
    return rows.map((r) => ({ phone: r.phone_e164, source: r.source, createdAt: r.created_at }));
  });
}

export async function addSuppression(db: Database, actor: Actor, phone: string): Promise<string> {
  const e164 = normalizeRecipient(phone);
  await inAgency(db, actor, async (client) => {
    allow(client, 'conversation.reply');
    await client.query('select app_suppression_add($1)', [e164]);
  });
  return e164;
}

export async function removeSuppression(db: Database, actor: Actor, phone: string): Promise<void> {
  const e164 = normalizeRecipient(phone);
  const removed = await inAgency(db, actor, async (client) => {
    allow(client, 'agency.update');
    const { rows } = await client.query<{ removed: boolean }>(
      'select app_suppression_remove($1) as removed',
      [e164],
    );
    return rows[0]?.removed === true;
  });
  if (!removed) throw new DomainError('not_found');
}

/** Provider-reported costs per month, type and currency (owner or admin). */
export async function usageSummary(db: Database, actor: Actor): Promise<UsageLine[]> {
  return inAgency(db, actor, async (client) => {
    allow(client, 'billing.read');
    const { rows } = await client.query<{
      month: string;
      entry_type: UsageLine['entryType'];
      currency: string;
      messages: string;
      segments: string;
      amount_micros: string;
    }>(
      `select to_char(created_at at time zone 'UTC', 'YYYY-MM') as month, entry_type, currency,
              count(*) as messages, coalesce(sum(segments), 0) as segments, sum(amount_micros) as amount_micros
         from usage_ledger where agency_id = $1
        group by 1, 2, 3 order by 1 desc, 2, 3`,
      [client.agencyId],
    );
    return rows.map((r) => ({
      month: r.month,
      entryType: r.entry_type,
      currency: r.currency,
      messages: Number(r.messages),
      segments: Number(r.segments),
      amountMicros: Number(r.amount_micros),
    }));
  });
}

/** A value that changes whenever any conversation or message of the agency does (the live inbox polls it). */
export async function inboxRevision(db: Database, actor: Actor): Promise<string> {
  return inAgency(db, actor, async (client) => {
    const { rows } = await client.query<{ revision: string }>(
      `select count(*) || ':' || coalesce(sum(revision), 0) as revision from conversations
        where agency_id = $1`,
      [client.agencyId],
    );
    return rows[0]?.revision ?? '0:0';
  });
}
