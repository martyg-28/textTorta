import { randomInt, randomUUID } from 'node:crypto';
import type { AvailableNumber, MessagingProvider } from './provider';

/**
 * The provider of development and tests: it contacts nobody and delivers nothing. Numbers are in the
 * fictional 555-01XX range. Refused when TT_ENV=production, here and by the configuration check.
 */
export class SandboxProvider implements MessagingProvider {
  readonly name = 'sandbox' as const;
  /** What would have been sent, for tests. */
  readonly sent: { from: string; to: string; text: string }[] = [];

  constructor(ttEnv: string | undefined) {
    if (ttEnv === 'production') {
      throw new Error('the sandbox messaging provider is not allowed when TT_ENV=production');
    }
  }

  sendMessage(message: {
    from: string;
    to: string;
    text: string;
  }): Promise<{ providerMessageId: string }> {
    this.sent.push({ ...message });
    return Promise.resolve({ providerMessageId: `sandbox-${randomUUID()}` });
  }

  searchNumbers(query: { areaCode: string; limit: number }): Promise<AvailableNumber[]> {
    const start = randomInt(100);
    return Promise.resolve(
      Array.from({ length: Math.min(query.limit, 100) }, (_, i) => ({
        e164: `+1${query.areaCode}55501${String((start + i) % 100).padStart(2, '0')}`,
        region: 'Sandbox',
        monthlyCost: null,
      })),
    );
  }

  orderNumber(): Promise<{ providerRef: string; status: 'active' }> {
    return Promise.resolve({ providerRef: `sandbox-${randomUUID()}`, status: 'active' });
  }
}
