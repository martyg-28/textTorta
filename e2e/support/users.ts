import type { TestOidcUser } from './oidc-provider';

/** Seeded identities of the test provider. Distinct addresses per spec file keep the specs independent. */
export const USERS = {
  journeyOwner: { sub: 'j-owner', email: 'owner.journey@e2e.example', emailVerified: true },
  journeyAgent: { sub: 'j-agent', email: 'agent.journey@e2e.example', emailVerified: true },
  errOwner: { sub: 'e-owner', email: 'owner.errors@e2e.example', emailVerified: true },
  errStranger: { sub: 'e-stranger', email: 'stranger.errors@e2e.example', emailVerified: true },
  errUnverified: {
    sub: 'e-unverified',
    email: 'unverified.errors@e2e.example',
    emailVerified: false,
  },
  errLate: { sub: 'e-late', email: 'late.errors@e2e.example', emailVerified: true },
  errRevoked: { sub: 'e-revoked', email: 'revoked.errors@e2e.example', emailVerified: true },
  // Amazon Cognito sends email_verified as the string "true" in some tokens.
  errCognitoStyle: { sub: 'e-cognito', email: 'cognito.errors@e2e.example', emailVerified: 'true' },
  multiOwner: { sub: 'm-owner', email: 'owner.multi@e2e.example', emailVerified: true },
  unverifiedOwner: {
    sub: 'u-owner',
    email: 'owner.unverified@e2e.example',
    emailVerified: false,
  },
  logoutUser: { sub: 'l-user', email: 'user.logout@e2e.example', emailVerified: true },
  authUser: { sub: 'a-user', email: 'user.auth@e2e.example', emailVerified: true },
  inboxOwner: { sub: 'i-owner', email: 'owner.inbox@e2e.example', emailVerified: true },
  contactsOwner: { sub: 'c-owner', email: 'owner.contacts@e2e.example', emailVerified: true },
  contactsAgent: { sub: 'c-agent', email: 'agent.contacts@e2e.example', emailVerified: true },
} as const satisfies Record<string, TestOidcUser>;
