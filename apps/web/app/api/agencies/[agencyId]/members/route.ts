import { listMembers } from '@texttorta/core';
import { agencyIdParam, authedRoute, json, unsupportedMethods } from '../../../../../lib/http';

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

// Every other method: a JSON 405 with Allow, a request id and a log line (see unsupportedMethods).
export const { POST, PUT, PATCH, DELETE, OPTIONS } = unsupportedMethods(
  '/api/agencies/:agencyId/members',
  ['GET'],
);
