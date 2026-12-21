import { getAgency, renameAgency } from '@texttorta/core';
import {
  agencyIdParam,
  authedRoute,
  json,
  readJson,
  unsupportedMethods,
} from '../../../../lib/http';
import { renameAgencySchema } from '../../../../lib/schemas';

export const dynamic = 'force-dynamic';

interface Params {
  agencyId: string;
}

const view = (agency: Awaited<ReturnType<typeof getAgency>>) => ({
  agency: {
    id: agency.id,
    name: agency.name,
    slug: agency.slug,
    liveSendingEnabled: agency.liveSendingEnabled,
  },
  role: agency.role,
});

export const GET = authedRoute<Params>(
  { route: '/api/agencies/:agencyId' },
  async ({ app, user, params, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    return json(view(await getAgency(app.db, { userId: user.userId, agencyId })));
  },
);

/** Rename the agency (owner or admin). */
export const PATCH = authedRoute<Params>(
  { route: '/api/agencies/:agencyId' },
  async ({ app, user, params, request, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const { name } = await readJson(request, renameAgencySchema);
    const actor = { userId: user.userId, agencyId };
    await renameAgency(app.db, actor, name);
    return json(view(await getAgency(app.db, actor)));
  },
);

// Every other method: a JSON 405 with Allow, a request id and a log line (see unsupportedMethods).
export const { POST, PUT, DELETE, OPTIONS } = unsupportedMethods('/api/agencies/:agencyId', [
  'GET',
  'PATCH',
]);
