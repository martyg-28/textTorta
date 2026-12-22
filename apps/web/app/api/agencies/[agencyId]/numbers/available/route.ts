import { searchNumbers } from '@texttorta/core';
import { messagingNotConfigured } from '../../../../../../lib/errors';
import { agencyIdParam, authedRoute, json, unsupportedMethods } from '../../../../../../lib/http';

export const dynamic = 'force-dynamic';

interface Params {
  agencyId: string;
}

/** Numbers the provider offers in an area code (owner or admin). */
export const GET = authedRoute<Params>(
  { route: '/api/agencies/:agencyId/numbers/available' },
  async ({ app, user, params, request, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const actor = { userId: user.userId, agencyId };
    const areaCode = new URL(request.url).searchParams.get('areaCode') ?? '';
    const numbers = await searchNumbers(app.db, actor, app.messaging, areaCode);
    if (numbers === null) throw messagingNotConfigured();
    return json({ numbers });
  },
);

export const { POST, PUT, PATCH, DELETE, OPTIONS } = unsupportedMethods(
  '/api/agencies/:agencyId/numbers/available',
  ['GET'],
);
