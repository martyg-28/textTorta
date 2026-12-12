import {
  AdminCreateUserCommand,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import type { IdentityProvider } from '@texttorta/core';

/** The identity provider could not be reached or refused the request. The message never contains the address. */
export class IdentityProviderError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'IdentityProviderError';
  }
}

export interface CognitoIdentityProviderOptions {
  userPoolId: string;
  region: string;
  /** Test seam; defaults to a client for `region` using the ambient AWS credentials (task role). */
  client?: CognitoIdentityProviderClient;
}

/**
 * Amazon Cognito adapter. Creating the account uses `AdminCreateUser` with the address as the user name and
 * `MessageAction: SUPPRESS`: Cognito sends no email of its own, because delivering the invite link is not
 * implemented and the address is not marked verified here (the person proves it when Cognito verifies it).
 * Assumes a pool that uses the email address as the sign-in name. An account that already exists
 * (`UsernameExistsException`) is success: inviting someone twice, or someone who already has an account,
 * is normal.
 */
export class CognitoIdentityProvider implements IdentityProvider {
  private readonly userPoolId: string;
  private readonly client: CognitoIdentityProviderClient;

  constructor(options: CognitoIdentityProviderOptions) {
    this.userPoolId = options.userPoolId;
    this.client = options.client ?? new CognitoIdentityProviderClient({ region: options.region });
  }

  async createInvitedUser(input: { email: string }): Promise<void> {
    try {
      await this.client.send(
        new AdminCreateUserCommand({
          UserPoolId: this.userPoolId,
          Username: input.email,
          UserAttributes: [{ Name: 'email', Value: input.email }],
          MessageAction: 'SUPPRESS',
        }),
      );
    } catch (error) {
      // Matched by name as well as by class: the SDK builds the error from the wire name.
      if (error instanceof Error && error.name === 'UsernameExistsException') return;
      throw new IdentityProviderError('the identity provider could not create the invited user', {
        cause: error,
      });
    }
  }
}
