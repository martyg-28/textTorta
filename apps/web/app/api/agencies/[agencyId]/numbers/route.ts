import { listNumbers, normalizeRecipient, orderNumber } from '@texttorta/core';
import { messagingNotConfigured } from '../../../../../lib/errors';
import {
  agencyIdParam,
  authedRoute,
  json,
  readJson,
  unsupportedMethods,
} from '../../../../../lib/http';
import { orderNumberSchema } from '../../../../../lib/schemas';

export const dynamic = 'force-dynamic';

interface Params {
  agencyId: string;
}

/** The agency's numbers. */
export const GET = authedRoute<Params>(
  { route: '/api/agencies/:agencyId/numbers' },
  async ({ app, user, params, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const actor = { userId: user.userId, agencyId };
    return json({ numbers: await listNumbers(app.db, actor) });
  },
);

/** Order a number (owner or admin). */
export const POST = authedRoute<Params>(
  { route: '/api/agencies/:agencyId/numbers' },
  async ({ app, user, params, request, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const actor = { userId: user.userId, agencyId };
    const { number } = await readJson(request, orderNumberSchema);
    const ordered = await orderNumber(app.db, actor, app.messaging, normalizeRecipient(number));
    if (ordered === null) throw messagingNotConfigured();
    return json({ number: ordered }, { status: 201 });
  },
);

export const { PUT, PATCH, DELETE, OPTIONS } = unsupportedMethods(
  '/api/agencies/:agencyId/numbers',
  ['GET', 'POST'],
);
