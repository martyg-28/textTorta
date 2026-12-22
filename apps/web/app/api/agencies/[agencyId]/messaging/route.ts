import { getGate, setHelpText } from '@texttorta/core';
import {
  agencyIdParam,
  authedRoute,
  json,
  readJson,
  unsupportedMethods,
} from '../../../../../lib/http';
import { helpTextSchema } from '../../../../../lib/schemas';

export const dynamic = 'force-dynamic';

interface Params {
  agencyId: string;
}

/** The live-send gate and the HELP text. */
export const GET = authedRoute<Params>(
  { route: '/api/agencies/:agencyId/messaging' },
  async ({ app, user, params, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const actor = { userId: user.userId, agencyId };
    return json({ messaging: await getGate(app.db, actor, app.messaging) });
  },
);

/** Change the HELP reply (owner or admin). Sending approval is not settable here. */
export const PATCH = authedRoute<Params>(
  { route: '/api/agencies/:agencyId/messaging' },
  async ({ app, user, params, request, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const actor = { userId: user.userId, agencyId };
    const { helpText } = await readJson(request, helpTextSchema);
    await setHelpText(app.db, actor, helpText);
    return json({ helpText });
  },
);

export const { POST, PUT, DELETE, OPTIONS } = unsupportedMethods(
  '/api/agencies/:agencyId/messaging',
  ['GET', 'PATCH'],
);
