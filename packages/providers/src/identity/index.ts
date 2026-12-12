import type { IdentityProvider, IdentityProviderConfig } from '@texttorta/core';
import { CognitoIdentityProvider } from './cognito';
import { NoneIdentityProvider } from './none';

export { CognitoIdentityProvider, IdentityProviderError } from './cognito';
export type { CognitoIdentityProviderOptions } from './cognito';
export { NoneIdentityProvider } from './none';

/** The adapter the configuration selects: Cognito when a user pool is configured, otherwise `none`. */
export function createIdentityProvider(config: IdentityProviderConfig): IdentityProvider {
  return config.kind === 'cognito'
    ? new CognitoIdentityProvider({ userPoolId: config.userPoolId, region: config.region })
    : new NoneIdentityProvider();
}
