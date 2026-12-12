/**
 * Port to the external identity provider (Amazon Cognito in production). Adapters live in
 * `packages/providers`; core only knows this interface.
 */
export interface IdentityProvider {
  /**
   * Make sure the provider has an account for an invited address, so the person can sign in and accept the
   * invite. Idempotent: an account that already exists is success. The address must already be normalised.
   * Delivering the invite link is NOT part of this call.
   */
  createInvitedUser(input: { email: string }): Promise<void>;
}
