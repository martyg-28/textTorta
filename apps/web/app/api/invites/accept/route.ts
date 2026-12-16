import { acceptInvite } from '@texttorta/core';
import { agencyCookie } from '../../../../lib/auth';
import { authedRoute, json, readJson, unsupportedMethods } from '../../../../lib/http';
import { acceptInviteSchema } from '../../../../lib/schemas';

export const dynamic = 'force-dynamic';

/**
 * Accept an invite as the signed-in user. The database checks that the invite is pending and that the
 * user's address equals the invited one and is verified by the identity provider; each failure has its own code.
 */
export const POST = authedRoute(
  { route: '/api/invites/accept' },
  async ({ app, user, request, bindAgency }) => {
    const { token } = await readJson(request, acceptInviteSchema);
    const joined = await acceptInvite(app.db, { userId: user.userId, token });
    bindAgency(joined.agencyId);
    return json(
      { agencyId: joined.agencyId, role: joined.role },
      { cookies: [agencyCookie(app, joined.agencyId)] },
    );
  },
);

// Every other method: a JSON 405 with Allow, a request id and a log line (see unsupportedMethods).
export const { GET, PUT, PATCH, DELETE, HEAD, OPTIONS } = unsupportedMethods(
  '/api/invites/accept',
  ['POST'],
);
