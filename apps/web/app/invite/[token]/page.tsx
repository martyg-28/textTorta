import { DomainError, hashInviteToken, type DomainErrorCode } from '@texttorta/core';
import { notFound } from 'next/navigation';
import { Shell } from '../../_components/Shell';
import { getApp, withInFlight } from '../../../lib/app';
import { describeError } from '../../../lib/errors';
import { getViewer } from '../../../lib/viewer';
import { AcceptInviteButton } from './AcceptInviteButton';

export const dynamic = 'force-dynamic';

const messageFor = (code: DomainErrorCode): string => describeError(new DomainError(code)).message;

const ROLE_LABEL = { owner: 'an owner', admin: 'an admin', agent: 'an agent' } as const;

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const viewer = await getViewer();
  if (token.length === 0 || token.length > 256) notFound();
  // Counted as in flight, so a shutdown drain does not close the pools under the lookup.
  const invite = await withInFlight(async () => {
    const app = viewer?.app ?? (await getApp());
    return app.db.system.lookupInvite(hashInviteToken(token));
  });
  if (invite === null) notFound();

  const heading = (
    <h1>
      Join {invite.agencyName} as {ROLE_LABEL[invite.role]}
    </h1>
  );

  if (viewer === null) {
    return (
      <main>
        {heading}
        <p>Sign in with the email address this invitation was sent to, then accept it.</p>
        <p className="muted">
          No account yet? Register on the sign-in page with that same address and confirm it from
          the email you receive, then open this link again.
        </p>
        <p>
          <a
            className="button"
            href={`/api/auth/login?returnTo=${encodeURIComponent(`/invite/${token}`)}`}
          >
            Sign in to continue
          </a>
        </p>
      </main>
    );
  }

  let problem: string | null = null;
  if (invite.status === 'accepted') problem = messageFor('invite_already_accepted');
  else if (invite.status === 'revoked') problem = messageFor('invite_revoked');
  else if (invite.status === 'expired') problem = messageFor('invite_expired');
  else if (viewer.user.email !== invite.email) problem = messageFor('invite_email_mismatch');
  else if (!viewer.user.emailVerified) problem = messageFor('email_not_verified');
  else if (viewer.memberships.some((m) => m.agencyId === invite.agencyId)) {
    problem = messageFor('already_member');
  }

  return (
    <Shell viewer={viewer}>
      {heading}
      {problem === null ? (
        <>
          <p>
            You are signed in as <strong>{viewer.user.email}</strong>, the address this invitation
            was sent to.
          </p>
          <AcceptInviteButton token={token} />
        </>
      ) : (
        <div className="card" role="alert" data-testid="invite-problem">
          <p className="error">{problem}</p>
          <p className="muted">
            {invite.status === 'pending'
              ? 'Sign out and sign in again with the invited address, or ask the person who invited you for a new link.'
              : 'Ask the person who invited you for a new link.'}
          </p>
        </div>
      )}
    </Shell>
  );
}
