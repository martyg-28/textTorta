import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';

/**
 * Test-only: a throwaway Ed25519 key pair and events signed the way the application assumes Telnyx signs
 * them (see messaging/telnyx.ts). Generated at test time; nothing is committed.
 */
export interface WebhookSigner {
  /** The value for TELNYX_PUBLIC_KEY. */
  publicKey: string;
  headers(body: string, timestampSeconds?: number): Record<string, string>;
}

export function createWebhookSigner(): WebhookSigner {
  const pair = generateKeyPairSync('ed25519');
  return {
    publicKey: pair.publicKey
      .export({ type: 'spki', format: 'der' })
      .subarray(-32)
      .toString('base64'),
    headers(body, timestampSeconds = Math.floor(Date.now() / 1000)) {
      const signature = sign(null, Buffer.from(`${timestampSeconds}|${body}`), pair.privateKey);
      return {
        'telnyx-signature-ed25519': signature.toString('base64'),
        'telnyx-timestamp': String(timestampSeconds),
      };
    },
  };
}

export function inboundEvent(input: {
  from: string;
  to: string;
  text: string;
  eventId?: string;
  messageId?: string;
  cost?: { amount: string; currency: string };
}): string {
  return JSON.stringify({
    data: {
      id: input.eventId ?? randomUUID(),
      event_type: 'message.received',
      payload: {
        id: input.messageId ?? randomUUID(),
        direction: 'inbound',
        from: { phone_number: input.from },
        to: [{ phone_number: input.to }],
        text: input.text,
        parts: 1,
        ...(input.cost === undefined ? {} : { cost: input.cost }),
      },
    },
  });
}

export function statusEvent(input: {
  messageId: string;
  from: string;
  to: string;
  status: string;
  eventType?: 'message.sent' | 'message.finalized';
  eventId?: string;
  cost?: { amount: string; currency: string };
  errorCode?: string;
}): string {
  return JSON.stringify({
    data: {
      id: input.eventId ?? randomUUID(),
      event_type: input.eventType ?? 'message.finalized',
      payload: {
        id: input.messageId,
        direction: 'outbound',
        from: { phone_number: input.from },
        to: [{ phone_number: input.to, status: input.status }],
        parts: 1,
        ...(input.cost === undefined ? {} : { cost: input.cost }),
        errors: input.errorCode === undefined ? [] : [{ code: input.errorCode }],
      },
    },
  });
}
