import { markConversationRead } from '@texttorta/core';
import {
  agencyIdParam,
  authedRoute,
  json,
  unsupportedMethods,
} from '../../../../../../../lib/http';

export const dynamic = 'force-dynamic';

interface Params {
  agencyId: string;
  conversationId: string;
}

/** Mark the conversation read for the shared inbox. */
export const POST = authedRoute<Params>(
  { route: '/api/agencies/:agencyId/conversations/:conversationId/read' },
  async ({ app, user, params, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const actor = { userId: user.userId, agencyId };
    await markConversationRead(app.db, actor, params.conversationId);
    return json({ unreadCount: 0 });
  },
);

export const { GET, PUT, PATCH, DELETE, HEAD, OPTIONS } = unsupportedMethods(
  '/api/agencies/:agencyId/conversations/:conversationId/read',
  ['POST'],
);
