import { getConversation, replyToConversation } from '@texttorta/core';
import {
  agencyIdParam,
  authedRoute,
  json,
  readJson,
  unsupportedMethods,
} from '../../../../../../../lib/http';
import { replySchema } from '../../../../../../../lib/schemas';

export const dynamic = 'force-dynamic';

interface Params {
  agencyId: string;
  conversationId: string;
}

/** One conversation and its messages. */
export const GET = authedRoute<Params>(
  { route: '/api/agencies/:agencyId/conversations/:conversationId/messages' },
  async ({ app, user, params, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const actor = { userId: user.userId, agencyId };
    return json(await getConversation(app.db, actor, params.conversationId));
  },
);

/** Reply. The message is `queued`, or `held` when the live-send gate is closed. */
export const POST = authedRoute<Params>(
  { route: '/api/agencies/:agencyId/conversations/:conversationId/messages' },
  async ({ app, user, params, request, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const actor = { userId: user.userId, agencyId };
    const { body } = await readJson(request, replySchema);
    const message = await replyToConversation(
      app.db,
      actor,
      app.messaging,
      params.conversationId,
      body,
    );
    return json({ message }, { status: 201 });
  },
);

export const { PUT, PATCH, DELETE, OPTIONS } = unsupportedMethods(
  '/api/agencies/:agencyId/conversations/:conversationId/messages',
  ['GET', 'POST'],
);
