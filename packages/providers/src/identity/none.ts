import type { IdentityProvider } from '@texttorta/core';

/**
 * Selected when no user pool is configured (local development, tests, the test issuer): the invited person
 * is expected to sign in with whatever account the configured issuer already has.
 */
export class NoneIdentityProvider implements IdentityProvider {
  createInvitedUser(): Promise<void> {
    return Promise.resolve();
  }
}
