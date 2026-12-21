import { listConversations } from '@texttorta/core';
import { agencyIdParam, authedRoute, json, unsupportedMethods } from '../../../../../lib/http';

export const dynamic = 'force-dynamic';

interface Params {
  agencyId: string;
}

/** The shared inbox, newest first. */
export const GET = authedRoute<Params>(
  { route: '/api/agencies/:agencyId/conversations' },
  async ({ app, user, params, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const actor = { userId: user.userId, agencyId };
    return json({ conversations: await listConversations(app.db, actor) });
  },
);

export const { POST, PUT, PATCH, DELETE, OPTIONS } = unsupportedMethods(
  '/api/agencies/:agencyId/conversations',
  ['GET'],
);
