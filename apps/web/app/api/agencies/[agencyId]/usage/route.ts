import { usageSummary } from '@texttorta/core';
import { agencyIdParam, authedRoute, json, unsupportedMethods } from '../../../../../lib/http';

export const dynamic = 'force-dynamic';

interface Params {
  agencyId: string;
}

/** Provider-reported costs by month (owner or admin). */
export const GET = authedRoute<Params>(
  { route: '/api/agencies/:agencyId/usage' },
  async ({ app, user, params, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const actor = { userId: user.userId, agencyId };
    return json({ usage: await usageSummary(app.db, actor) });
  },
);

export const { POST, PUT, PATCH, DELETE, OPTIONS } = unsupportedMethods(
  '/api/agencies/:agencyId/usage',
  ['GET'],
);
