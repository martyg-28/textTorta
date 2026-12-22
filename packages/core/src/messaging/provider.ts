/**
 * The port every SMS provider sits behind. Nothing outside an adapter knows a provider's API shape.
 */

export type ProviderName = 'telnyx' | 'sandbox';

export interface AvailableNumber {
  e164: string;
  region: string | null;
  /** The provider's quoted monthly price, when it gives one. A quote, not a charge: it never enters the ledger. */
  monthlyCost: { amountMicros: number; currency: string } | null;
}

export interface Cost {
  amountMicros: number;
  currency: string;
}

/** A verified provider event, reduced to what the application acts on. */
export type ProviderEvent =
  | {
      kind: 'inbound';
      eventId: string;
      eventType: string;
      providerMessageId: string;
      from: string;
      to: string;
      text: string;
      cost: Cost | null;
      segments: number | null;
    }
  | {
      kind: 'status';
      eventId: string;
      eventType: string;
      providerMessageId: string;
      from: string | null;
      /** null when the report changes nothing (still queued at the provider). */
      status: 'sent' | 'delivered' | 'failed' | null;
      cost: Cost | null;
      segments: number | null;
      errorCode: string | null;
      /** When the provider says it happened; absent: unknown, and the time of receipt is used. */
      occurredAt?: Date;
    }
  | { kind: 'other'; eventId: string; eventType: string };

/**
 * retryable: the provider certainly did not accept the request. permanent: it refused it. uncertain: it may
 * have accepted it (timeout, server error), so it must not be sent again automatically.
 */
export type ProviderErrorKind = 'retryable' | 'permanent' | 'uncertain';

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  /** A short stable code, safe to store and log (never provider response text). */
  readonly code: string;

  constructor(kind: ProviderErrorKind, code: string, options?: ErrorOptions) {
    super(code, options);
    this.name = 'ProviderError';
    this.kind = kind;
    this.code = code;
  }
}

export const isProviderError = (error: unknown): error is ProviderError =>
  error instanceof ProviderError || (error instanceof Error && error.name === 'ProviderError');

export interface MessagingProvider {
  readonly name: ProviderName;
  sendMessage(message: {
    from: string;
    to: string;
    text: string;
  }): Promise<{ providerMessageId: string }>;
  searchNumbers(query: { areaCode: string; limit: number }): Promise<AvailableNumber[]>;
  orderNumber(e164: string): Promise<{ providerRef: string; status: 'active' | 'pending' }>;
}
