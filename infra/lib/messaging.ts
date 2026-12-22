import { aws_ecs as ecs } from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import type { PlatformStack } from './platform-stack';

export interface MessagingSettings {
  /** The same for web and worker: they must agree on LIVE_SENDING_ENABLED. */
  environment: { MESSAGING_PROVIDER: 'none' | 'telnyx'; LIVE_SENDING_ENABLED: 'true' | 'false' };
  secrets: Record<string, ecs.Secret>;
}

/**
 * The messaging variables of the web and worker tasks, from context. Both default to off. The Telnyx secrets
 * reach the tasks only with `-c messagingProvider=telnyx`: until an operator has set them, the placeholders
 * hold random text, which the application would refuse as a public key at startup.
 */
export function messagingSettings(scope: Construct, platform: PlatformStack): MessagingSettings {
  const context = (key: string, fallback: string): string => {
    const value: unknown = scope.node.tryGetContext(key);
    return typeof value === 'string' && value !== '' ? value : fallback;
  };
  const provider = context('messagingProvider', 'none');
  if (provider !== 'none' && provider !== 'telnyx') {
    throw new Error('Context value messagingProvider must be none or telnyx');
  }
  const live = context('liveSendingEnabled', 'false');
  if (live !== 'true' && live !== 'false') {
    throw new Error('Context value liveSendingEnabled must be true or false');
  }
  if (live === 'true' && provider === 'none') {
    throw new Error('liveSendingEnabled=true needs messagingProvider=telnyx');
  }
  const secrets =
    provider === 'telnyx'
      ? Object.fromEntries(
          Object.entries(platform.telnyxSecrets).map(([name, secret]) => [
            name,
            ecs.Secret.fromSecretsManager(secret),
          ]),
        )
      : {};
  return {
    environment: { MESSAGING_PROVIDER: provider, LIVE_SENDING_ENABLED: live },
    secrets,
  };
}
