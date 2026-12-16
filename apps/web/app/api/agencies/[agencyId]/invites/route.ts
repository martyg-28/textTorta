import { inviteMember, listPendingInvites, normalizeEmail } from '@texttorta/core';
import {
  agencyIdParam,
  authedRoute,
  json,
  readJson,
  unsupportedMethods,
} from '../../../../../lib/http';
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
 * Invite someone. The response carries the invite link exactly once: only the token's hash is stored and the
 * token is never logged. Email delivery is NOT implemented, so the inviter must pass the link on.
 *
 * This never touches the identity provider: no account is created for the invitee. They register with the
 * provider themselves (self sign-up, which verifies their address) and then open the link. Creating accounts
 * on invite would give a signed-in user an unlimited way to create accounts for arbitrary addresses, and an
 * account with no verified address and no password is one nobody can sign in to.
 */
export const POST = authedRoute<Params>(
  { route: '/api/agencies/:agencyId/invites' },
  async ({ app, user, params, request, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const body = await readJson(request, inviteSchema);
    const created = await inviteMember(
      app.db,
      { userId: user.userId, agencyId },
      { email: body.email, role: body.role },
    );
    // The database has validated the address as plain ASCII; this is its normalisation (trim, lower-case).
    const email = normalizeEmail(body.email);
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
      },
      { status: 201 },
    );
  },
);

// Every other method: a JSON 405 with Allow, a request id and a log line (see unsupportedMethods).
export const { PUT, PATCH, DELETE, OPTIONS } = unsupportedMethods(
  '/api/agencies/:agencyId/invites',
  ['GET', 'POST'],
);
