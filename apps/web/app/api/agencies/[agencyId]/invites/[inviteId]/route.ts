import { DomainError, revokeInvite } from '@texttorta/core';
import { agencyIdParam, authedRoute } from '../../../../../../lib/http';

export const dynamic = 'force-dynamic';

export const DELETE = authedRoute<{ agencyId: string; inviteId: string }>(
  { route: '/api/agencies/:agencyId/invites/:inviteId' },
  async ({ app, user, params, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const revoked = await revokeInvite(
      app.db,
      { userId: user.userId, agencyId },
      { inviteId: params.inviteId },
    );
    if (!revoked) throw new DomainError('not_found');
    return new Response(null, { status: 204 });
  },
);
