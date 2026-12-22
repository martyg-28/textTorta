import type { KeyObject } from 'node:crypto';
import { z } from 'zod';
import { parseEnv, type Env } from '../config';
import type { MessagingProvider } from './provider';
import { SandboxProvider } from './sandbox';
import { TelnyxProvider, telnyxPublicKey } from './telnyx';

export const messagingConfigSchema = z
  .object({
    TT_ENV: z.string().optional(),
    MESSAGING_PROVIDER: z.enum(['none', 'sandbox', 'telnyx']).default('none'),
    /** The environment's half of the live-send gate. Off unless exactly `true`. */
    LIVE_SENDING_ENABLED: z.enum(['true', 'false']).default('false'),
    TELNYX_API_KEY: z.string().min(1).optional(),
    TELNYX_PUBLIC_KEY: z
      .string()
      .refine((v) => telnyxPublicKey(v) !== null, {
        message: 'must be a base64 Ed25519 public key (32 bytes)',
      })
      .optional(),
    TELNYX_MESSAGING_PROFILE_ID: z.string().min(1).max(200).optional(),
  })
  .superRefine((env, ctx) => {
    const issue = (name: string, message: string): void =>
      ctx.addIssue({ code: 'custom', path: [name], message });
    if (env.MESSAGING_PROVIDER === 'sandbox' && env.TT_ENV === 'production') {
      issue('MESSAGING_PROVIDER', 'the sandbox provider is not allowed when TT_ENV=production');
    }
    if (env.MESSAGING_PROVIDER === 'telnyx') {
      for (const name of ['TELNYX_API_KEY', 'TELNYX_PUBLIC_KEY'] as const) {
        if (env[name] === undefined) issue(name, 'is required when MESSAGING_PROVIDER=telnyx');
      }
    }
    if (env.LIVE_SENDING_ENABLED === 'true' && env.MESSAGING_PROVIDER === 'none') {
      issue('LIVE_SENDING_ENABLED', 'cannot be true without a MESSAGING_PROVIDER');
    }
  });

export interface Messaging {
  /** null: no provider is configured (no number search or ordering; nothing is relayed). */
  provider: MessagingProvider | null;
  liveSendingEnabled: boolean;
  /** Verifies inbound webhooks; null: the webhook endpoint refuses everything. */
  webhookKey: KeyObject | null;
}

export function loadMessaging(env: Env = process.env): Messaging {
  const config = parseEnv(messagingConfigSchema, env);
  let provider: MessagingProvider | null = null;
  if (config.MESSAGING_PROVIDER === 'sandbox') provider = new SandboxProvider(config.TT_ENV);
  if (config.MESSAGING_PROVIDER === 'telnyx') {
    provider = new TelnyxProvider({
      apiKey: config.TELNYX_API_KEY as string,
      messagingProfileId: config.TELNYX_MESSAGING_PROFILE_ID,
    });
  }
  return {
    provider,
    liveSendingEnabled: config.LIVE_SENDING_ENABLED === 'true',
    webhookKey:
      config.TELNYX_PUBLIC_KEY === undefined ? null : telnyxPublicKey(config.TELNYX_PUBLIC_KEY),
  };
}
