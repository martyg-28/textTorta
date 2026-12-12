import {
  AdminCreateUserCommand,
  CognitoIdentityProviderClient,
  UsernameExistsException,
} from '@aws-sdk/client-cognito-identity-provider';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CognitoIdentityProvider,
  IdentityProviderError,
  NoneIdentityProvider,
  createIdentityProvider,
} from './index';

const cognito = mockClient(CognitoIdentityProviderClient);

beforeEach(() => {
  cognito.reset();
});

afterEach(() => {
  cognito.reset();
});

const make = (): CognitoIdentityProvider =>
  new CognitoIdentityProvider({
    userPoolId: 'us-east-1_Pool123',
    region: 'us-east-1',
    client: new CognitoIdentityProviderClient({ region: 'us-east-1' }),
  });

describe('Cognito identity provider adapter', () => {
  it('creates the invited user with AdminCreateUser and suppresses Cognito email', async () => {
    cognito.on(AdminCreateUserCommand).resolves({});
    await make().createInvitedUser({ email: 'invitee@example.com' });
    const calls = cognito.commandCalls(AdminCreateUserCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args[0].input).toEqual({
      UserPoolId: 'us-east-1_Pool123',
      Username: 'invitee@example.com',
      UserAttributes: [{ Name: 'email', Value: 'invitee@example.com' }],
      MessageAction: 'SUPPRESS',
    });
  });

  it('does not mark the address verified', async () => {
    cognito.on(AdminCreateUserCommand).resolves({});
    await make().createInvitedUser({ email: 'invitee@example.com' });
    const attrs = cognito.commandCalls(AdminCreateUserCommand)[0]?.args[0].input.UserAttributes;
    expect(attrs?.map((a) => a.Name)).toEqual(['email']);
  });

  it('treats UsernameExistsException as success', async () => {
    cognito
      .on(AdminCreateUserCommand)
      .rejects(new UsernameExistsException({ message: 'exists', $metadata: {} }));
    await expect(make().createInvitedUser({ email: 'a@example.com' })).resolves.toBeUndefined();
  });

  it('treats an error named UsernameExistsException as success too', async () => {
    const error = Object.assign(new Error('User account already exists'), {
      name: 'UsernameExistsException',
    });
    cognito.on(AdminCreateUserCommand).rejects(error);
    await expect(make().createInvitedUser({ email: 'a@example.com' })).resolves.toBeUndefined();
  });

  it('wraps every other failure without leaking the address', async () => {
    for (const name of [
      'NotAuthorizedException',
      'InvalidParameterException',
      'ThrottlingException',
    ]) {
      cognito
        .on(AdminCreateUserCommand)
        .rejects(
          Object.assign(new Error(`failed for secret.person@example.com (${name})`), { name }),
        );
      const error = await make()
        .createInvitedUser({ email: 'secret.person@example.com' })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(error).toBeInstanceOf(IdentityProviderError);
      expect((error as Error).message).not.toContain('secret.person');
      expect((error as Error).message).not.toContain('example.com');
    }
  });

  it('is called once per invite, not retried by the adapter', async () => {
    cognito.on(AdminCreateUserCommand).rejects(new Error('boom'));
    await make()
      .createInvitedUser({ email: 'a@example.com' })
      .catch(() => undefined);
    expect(cognito.commandCalls(AdminCreateUserCommand)).toHaveLength(1);
  });
});

describe('none identity provider adapter and selection', () => {
  it('does nothing', async () => {
    cognito.on(AdminCreateUserCommand).resolves({});
    await expect(new NoneIdentityProvider().createInvitedUser()).resolves.toBeUndefined();
    expect(cognito.calls()).toHaveLength(0);
  });

  it('is selected when no pool is configured, and Cognito when one is', () => {
    expect(createIdentityProvider({ kind: 'none' })).toBeInstanceOf(NoneIdentityProvider);
    expect(
      createIdentityProvider({
        kind: 'cognito',
        userPoolId: 'us-east-1_Pool123',
        region: 'us-east-1',
      }),
    ).toBeInstanceOf(CognitoIdentityProvider);
  });
});
