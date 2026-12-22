import {
  SandboxProvider,
  createDatabase,
  createLogger,
  ingestEvent,
  listConversations,
  orderNumber,
  replyToConversation,
  type Messaging,
} from '@texttorta/core';
import { createTenancyTestDatabase, type TenancyTestDatabase } from '@texttorta/core/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { makeAgency, withClient } from '../../../packages/core/test/helpers';
import { startRelay } from './relay';

let t: TenancyTestDatabase;
beforeAll(async () => {
  t = await createTenancyTestDatabase();
});
afterAll(async () => {
  await t.drop();
});

describe('worker outbox relay', () => {
  it('sends a queued message and stops cleanly', async () => {
    const config = {
      TT_ENV: 'test' as const,
      LOG_LEVEL: 'info' as const,
      DATABASE_URL: t.appUrl,
      DATABASE_URL_SYSTEM: t.systemUrl,
      DB_CONNECTION_TIMEOUT_MS: 5_000,
      DB_POOL_MAX: 2,
      DB_POOL_MAX_SYSTEM: 2,
      SEARCH_STATEMENT_TIMEOUT_MS: 2_000,
    };
    const provider = new SandboxProvider('test');
    const messaging: Messaging = { provider, liveSendingEnabled: true, webhookKey: null };
    const db = await createDatabase(config);
    try {
      const { agencyId, owner } = await makeAgency(db, 'relay');
      const actor = { agencyId, userId: owner.userId };
      await withClient(t.ownerUrl, (c) =>
        c.query('insert into agency_messaging (agency_id, sending_approved) values ($1, true)', [
          agencyId,
        ]),
      );
      await orderNumber(db, actor, messaging, '+13125550100');
      await ingestEvent(
        db,
        {
          kind: 'inbound',
          eventId: 'w1',
          eventType: 'message.received',
          providerMessageId: 'w1',
          from: '+13125550101',
          to: '+13125550100',
          text: 'hi',
          cost: null,
          segments: 1,
        },
        { providerName: 'sandbox', liveSendingEnabled: true },
      );
      const [conversation] = await listConversations(db, actor);
      if (conversation === undefined) throw new Error('no conversation');
      await replyToConversation(db, actor, messaging, conversation.id, 'from the worker');
    } finally {
      await db.close();
    }
    const lines: string[] = [];
    const logger = createLogger({
      level: 'info',
      destination: { write: (line: string) => void lines.push(line) },
    });
    const relay = startRelay(config, provider, true, logger, 20);
    try {
      await vi.waitFor(
        () => expect(provider.sent.map((m) => m.text)).toEqual(['from the worker']),
        {
          timeout: 10_000,
        },
      );
    } finally {
      await relay.stop();
    }
    const relayed = lines.find((line) => line.includes('outbox relayed'));
    expect(JSON.parse(relayed ?? '{}')).toMatchObject({
      claimed_count: 1,
      sent_count: 1,
      failed_count: 0,
    });
    expect(relayed).not.toContain('dropped_fields');
  });
});
