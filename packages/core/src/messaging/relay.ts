import type { Database } from '../db';
import { DEFAULT_TENANT_TIMEOUTS } from '../db/pools';
import { callSystem } from '../db/system';
import { isProviderError, type MessagingProvider, type ProviderEvent } from './provider';

/** How long a claimed row belongs to a relay. Far above the provider call timeout. */
export const OUTBOX_LEASE_SECONDS = 120;

const system = <R extends Record<string, unknown>>(
  db: Database,
  sql: string,
  values: readonly unknown[],
): Promise<R[]> => callSystem<R>(db.systemPool, DEFAULT_TENANT_TIMEOUTS, sql, values);

export interface RelayResult {
  claimed: number;
  sent: number;
  failed: number;
}

export interface RelayOptions {
  liveSendingEnabled: boolean;
  batch?: number;
  leaseSeconds?: number;
}

/**
 * One pass of the outbox relay. Each row is claimed (FOR UPDATE SKIP LOCKED), re-checked and marked
 * submitting in its own committed transaction, then sent. A crash at any point either leaves the row to be
 * claimed again (before submitting) or marks it dead and the message unknown (after): never a second send.
 */
export async function relayOutbox(
  db: Database,
  provider: MessagingProvider,
  options: RelayOptions,
): Promise<RelayResult> {
  const claimed = await system<{ o_id: string; o_token: string }>(
    db,
    'select o_id, o_token from system_outbox_claim($1, $2)',
    [options.batch ?? 10, options.leaseSeconds ?? OUTBOX_LEASE_SECONDS],
  );
  const result: RelayResult = { claimed: claimed.length, sent: 0, failed: 0 };
  for (const { o_id: id, o_token: token } of claimed) {
    const [message] = await system<{ o_from: string; o_to: string; o_body: string }>(
      db,
      'select o_from, o_to, o_body from system_outbox_submit($1, $2, $3)',
      [id, token, options.liveSendingEnabled],
    );
    if (message === undefined) continue;
    let providerMessageId: string;
    try {
      ({ providerMessageId } = await provider.sendMessage({
        from: message.o_from,
        to: message.o_to,
        text: message.o_body,
      }));
    } catch (error) {
      const known = isProviderError(error) ? error : null;
      const kind =
        known === null || known.kind === 'uncertain'
          ? 'uncertain'
          : known.kind === 'retryable'
            ? 'retry'
            : 'permanent';
      await system(db, 'select system_outbox_fail($1, $2, $3, $4)', [
        id,
        token,
        kind,
        known?.code ?? 'provider_error',
      ]);
      result.failed += 1;
      continue;
    }
    await system(db, 'select system_outbox_complete($1, $2, $3, $4)', [
      id,
      token,
      provider.name,
      providerMessageId,
    ]);
    result.sent += 1;
  }
  return result;
}

/** unmatched: a delivery report for one of our numbers that stayed unmatched too long and is given up. */
export type IngestOutcome = 'applied' | 'duplicate' | 'ignored' | 'retry' | 'unmatched';

/** Apply one verified provider event, atomically and at most once. */
export async function ingestEvent(
  db: Database,
  event: ProviderEvent,
  options: { providerName: 'telnyx' | 'sandbox'; liveSendingEnabled: boolean },
): Promise<IngestOutcome> {
  if (event.kind === 'other') return 'ignored';
  const { providerName } = options;
  const cost = event.cost;
  const [row] =
    event.kind === 'inbound'
      ? await system<{ outcome: IngestOutcome }>(
          db,
          `select system_messaging_ingest_inbound($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
             as outcome`,
          [
            providerName,
            event.eventId,
            event.eventType,
            event.providerMessageId,
            event.from,
            event.to,
            event.text,
            cost?.amountMicros ?? null,
            cost?.currency ?? null,
            event.segments,
            options.liveSendingEnabled,
            providerName,
          ],
        )
      : await system<{ outcome: IngestOutcome }>(
          db,
          `select system_messaging_ingest_status($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
             as outcome`,
          [
            providerName,
            event.eventId,
            event.eventType,
            event.providerMessageId,
            event.from,
            event.status,
            cost?.amountMicros ?? null,
            cost?.currency ?? null,
            event.segments,
            event.errorCode,
            event.occurredAt ?? null,
          ],
        );
  if (row === undefined) throw new Error('the ingest function returned no row');
  return row.outcome;
}
