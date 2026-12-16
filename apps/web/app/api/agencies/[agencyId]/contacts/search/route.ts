import { searchContacts } from '@texttorta/core';
import {
  agencyIdParam,
  authedRoute,
  json,
  readJson,
  unsupportedMethods,
} from '../../../../../../lib/http';
import { contactJson } from '../../../../../../lib/contacts';
import { searchContactsSchema } from '../../../../../../lib/schemas';

export const dynamic = 'force-dynamic';

/**
 * Search the agency's contacts (any active member). A POST so that what was typed never appears in a URL:
 * not in access logs, history, referrers or the log lines of this application. It changes nothing.
 */
export const POST = authedRoute<{ agencyId: string }>(
  { route: '/api/agencies/:agencyId/contacts/search' },
  async ({ app, user, params, request, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const body = await readJson(request, searchContactsSchema);
    const page = await searchContacts(app.db, { userId: user.userId, agencyId }, body, {
      statementTimeoutMs: app.runtime.SEARCH_STATEMENT_TIMEOUT_MS,
    });
    return json({
      items: page.items.map(contactJson),
      next_cursor: page.nextCursor,
      partial: page.partial,
    });
  },
);

// Every other method: a JSON 405 with Allow, a request id and a log line (see unsupportedMethods).
export const { GET, PUT, PATCH, DELETE, HEAD, OPTIONS } = unsupportedMethods(
  '/api/agencies/:agencyId/contacts/search',
  ['POST'],
);
