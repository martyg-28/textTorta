import { getAgency } from '@texttorta/core';
import { agencyCookie } from '../../../../lib/auth';
import { authedRoute, json, readJson } from '../../../../lib/http';
import { selectAgencySchema } from '../../../../lib/schemas';

export const dynamic = 'force-dynamic';

/** Select the active agency. Validated: the user must be an active member now, or 403 and no cookie is set. */
export const POST = authedRoute(
  { route: '/api/session/agency' },
  async ({ app, user, request, bindAgency }) => {
    const { agencyId } = await readJson(request, selectAgencySchema);
    bindAgency(agencyId);
    const agency = await getAgency(app.db, { userId: user.userId, agencyId });
    return json(
      { agencyId: agency.id, role: agency.role },
      { cookies: [agencyCookie(app, agency.id)] },
    );
  },
);
