import { createContact, listContacts } from '@texttorta/core';
import { agencyIdParam, authedRoute, json, readJson } from '../../../../../lib/http';
import { contactJson } from '../../../../../lib/contacts';
import {
  createContactSchema,
  listContactsQuerySchema,
  parseQuery,
} from '../../../../../lib/schemas';

export const dynamic = 'force-dynamic';

/** One page of contacts, or the matches of `q`. Any active member. */
export const GET = authedRoute<{ agencyId: string }>(
  { route: '/api/agencies/:agencyId/contacts' },
  async ({ app, user, params, request, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const query = parseQuery(request.url, listContactsQuerySchema);
    const page = await listContacts(app.db, { userId: user.userId, agencyId }, query);
    return json({
      contacts: page.contacts.map(contactJson),
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    });
  },
);

/** Add a contact (owner or admin). A contact has no consent and cannot be messaged. */
export const POST = authedRoute<{ agencyId: string }>(
  { route: '/api/agencies/:agencyId/contacts' },
  async ({ app, user, params, request, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const body = await readJson(request, createContactSchema);
    const created = await createContact(app.db, { userId: user.userId, agencyId }, body);
    return json(contactJson(created), { status: 201 });
  },
);
