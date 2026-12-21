import { addSuppression, listSuppressions, removeSuppression } from '@texttorta/core';
import {
  agencyIdParam,
  authedRoute,
  json,
  readJson,
  unsupportedMethods,
} from '../../../../../lib/http';
import { suppressionSchema } from '../../../../../lib/schemas';

export const dynamic = 'force-dynamic';

interface Params {
  agencyId: string;
}

/** Numbers this agency must not message. */
export const GET = authedRoute<Params>(
  { route: '/api/agencies/:agencyId/suppressions' },
  async ({ app, user, params, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const actor = { userId: user.userId, agencyId };
    return json({ suppressions: await listSuppressions(app.db, actor) });
  },
);

/** Add a number by hand (any member). */
export const POST = authedRoute<Params>(
  { route: '/api/agencies/:agencyId/suppressions' },
  async ({ app, user, params, request, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const actor = { userId: user.userId, agencyId };
    const { phone } = await readJson(request, suppressionSchema);
    return json({ phone: await addSuppression(app.db, actor, phone) }, { status: 201 });
  },
);

/** Remove a hand-added number (owner or admin). A recipient's opt-out cannot be removed. */
export const DELETE = authedRoute<Params>(
  { route: '/api/agencies/:agencyId/suppressions' },
  async ({ app, user, params, request, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const actor = { userId: user.userId, agencyId };
    const { phone } = await readJson(request, suppressionSchema);
    await removeSuppression(app.db, actor, phone);
    return json({ removed: true });
  },
);

export const { PUT, PATCH, OPTIONS } = unsupportedMethods('/api/agencies/:agencyId/suppressions', [
  'GET',
  'POST',
  'DELETE',
]);
