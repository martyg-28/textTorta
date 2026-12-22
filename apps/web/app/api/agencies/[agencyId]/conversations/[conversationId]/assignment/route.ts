import { assignConversation } from '@texttorta/core';
import {
  agencyIdParam,
  authedRoute,
  json,
  readJson,
  unsupportedMethods,
} from '../../../../../../../lib/http';
import { assignSchema } from '../../../../../../../lib/schemas';

export const dynamic = 'force-dynamic';

interface Params {
  agencyId: string;
  conversationId: string;
}

/** Assign or unassign. Agents may only take or release their own. */
export const PATCH = authedRoute<Params>(
  { route: '/api/agencies/:agencyId/conversations/:conversationId/assignment' },
  async ({ app, user, params, request, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const actor = { userId: user.userId, agencyId };
    const { userId } = await readJson(request, assignSchema);
    await assignConversation(app.db, actor, params.conversationId, userId);
    return json({ assignedTo: userId });
  },
);

export const { GET, POST, PUT, DELETE, HEAD, OPTIONS } = unsupportedMethods(
  '/api/agencies/:agencyId/conversations/:conversationId/assignment',
  ['PATCH'],
);
