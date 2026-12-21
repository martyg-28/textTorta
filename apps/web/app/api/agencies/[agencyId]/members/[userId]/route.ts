import { changeRole, removeMember } from '@texttorta/core';
import {
  agencyIdParam,
  authedRoute,
  json,
  readJson,
  unsupportedMethods,
} from '../../../../../../lib/http';
import { changeRoleSchema } from '../../../../../../lib/schemas';

export const dynamic = 'force-dynamic';

interface Params {
  agencyId: string;
  userId: string;
}

/** Change a member's role. The rules (who may grant or touch which role) are enforced by the service and the database. */
export const PATCH = authedRoute<Params>(
  { route: '/api/agencies/:agencyId/members/:userId' },
  async ({ app, user, params, request, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const { role } = await readJson(request, changeRoleSchema);
    await changeRole(
      app.db,
      { userId: user.userId, agencyId },
      { targetUserId: params.userId, role },
    );
    return json({ userId: params.userId.toLowerCase(), role });
  },
);

export const DELETE = authedRoute<Params>(
  { route: '/api/agencies/:agencyId/members/:userId' },
  async ({ app, user, params, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    await removeMember(app.db, { userId: user.userId, agencyId }, { targetUserId: params.userId });
    return new Response(null, { status: 204 });
  },
);

// Every other method: a JSON 405 with Allow, a request id and a log line (see unsupportedMethods).
export const { GET, POST, PUT, HEAD, OPTIONS } = unsupportedMethods(
  '/api/agencies/:agencyId/members/:userId',
  ['PATCH', 'DELETE'],
);
