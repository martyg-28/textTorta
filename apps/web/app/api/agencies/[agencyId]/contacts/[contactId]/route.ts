import { deleteContact, getContact, updateContact } from '@texttorta/core';
import {
  agencyIdParam,
  authedRoute,
  json,
  readJson,
  unsupportedMethods,
} from '../../../../../../lib/http';
import { contactJson } from '../../../../../../lib/contacts';
import { updateContactSchema } from '../../../../../../lib/schemas';

export const dynamic = 'force-dynamic';

interface Params {
  agencyId: string;
  contactId: string;
}

const ROUTE = '/api/agencies/:agencyId/contacts/:contactId';

export const GET = authedRoute<Params>(
  { route: ROUTE },
  async ({ app, user, params, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const found = await getContact(app.db, { userId: user.userId, agencyId }, params.contactId);
    return json(contactJson(found));
  },
);

export const PATCH = authedRoute<Params>(
  { route: ROUTE },
  async ({ app, user, params, request, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const body = await readJson(request, updateContactSchema);
    const updated = await updateContact(
      app.db,
      { userId: user.userId, agencyId },
      params.contactId,
      body,
    );
    return json(contactJson(updated));
  },
);

export const DELETE = authedRoute<Params>(
  { route: ROUTE },
  async ({ app, user, params, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    await deleteContact(app.db, { userId: user.userId, agencyId }, params.contactId);
    return new Response(null, { status: 204 });
  },
);

// Every other method: a JSON 405 with Allow, a request id and a log line (see unsupportedMethods).
export const { POST, PUT, HEAD, OPTIONS } = unsupportedMethods(ROUTE, ['GET', 'PATCH', 'DELETE']);
