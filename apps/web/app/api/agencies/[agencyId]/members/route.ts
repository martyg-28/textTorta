import { listMembers } from '@texttorta/core';
import { agencyIdParam, authedRoute, json } from '../../../../../lib/http';

export const dynamic = 'force-dynamic';

export const GET = authedRoute<{ agencyId: string }>(
  { route: '/api/agencies/:agencyId/members' },
  async ({ app, user, params, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const members = await listMembers(app.db, { userId: user.userId, agencyId });
    return json({
      members: members.map((m) => ({
        userId: m.userId,
        email: m.email,
        emailVerified: m.emailVerified,
        role: m.role,
        joinedAt: m.joinedAt.toISOString(),
      })),
    });
  },
);
