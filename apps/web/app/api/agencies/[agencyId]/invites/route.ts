import { inviteMember, listPendingInvites } from '@texttorta/core';
import { agencyIdParam, authedRoute, json, readJson } from '../../../../../lib/http';
import { inviteSchema } from '../../../../../lib/schemas';

export const dynamic = 'force-dynamic';

interface Params {
  agencyId: string;
}

/** Pending invites (owner or admin). Never includes a token: only its hash is stored. */
export const GET = authedRoute<Params>(
  { route: '/api/agencies/:agencyId/invites' },
  async ({ app, user, params, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const pending = await listPendingInvites(app.db, { userId: user.userId, agencyId });
    return json({
      invites: pending.map((i) => ({
        id: i.id,
        email: i.email,
        role: i.role,
        expiresAt: i.expiresAt.toISOString(),
      })),
    });
  },
);

/**
 * Invite someone. The response carries the invite link exactly once: only the token's hash is stored and
 * the token is never logged. Email delivery is NOT implemented, so the inviter must pass the link on.
 */
export const POST = authedRoute<Params>(
  { route: '/api/agencies/:agencyId/invites' },
  async ({ app, user, params, request, bindAgency, log }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const body = await readJson(request, inviteSchema);
    const created = await inviteMember(
      app.db,
      { userId: user.userId, agencyId },
      { email: body.email, role: body.role },
    );
    // The database has validated the address as plain ASCII; this is its normalisation (trim, lower-case).
    const email = body.email.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '').toLowerCase();
    let identityProvider: 'created' | 'skipped' | 'failed' =
      app.auth.identityProvider.kind === 'none' ? 'skipped' : 'created';
    if (identityProvider === 'created') {
      try {
        await app.identity.createInvitedUser({ email });
      } catch (error) {
        // The invite exists and the link still works for someone who already has an account.
        identityProvider = 'failed';
        log.warn(
          { agency_id: agencyId, error_kind: error instanceof Error ? error.name : 'unknown' },
          'identity provider could not create the invited user',
        );
      }
    }
    return json(
      {
        invite: {
          id: created.inviteId,
          email,
          role: body.role,
          expiresAt: created.expiresAt.toISOString(),
        },
        inviteUrl: `${app.auth.appBaseUrl}/invite/${created.token}`,
        emailDelivery: 'not_sent',
        identityProvider,
      },
      { status: 201 },
    );
  },
);
