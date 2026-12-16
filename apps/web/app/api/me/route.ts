import { authedRoute, json, unsupportedMethods } from '../../../lib/http';
import { selectedAgencyId } from '../../../lib/auth';

export const dynamic = 'force-dynamic';

/** The signed-in user and their active memberships, read from the database now. */
export const GET = authedRoute({ route: '/api/me' }, async ({ app, user, request }) => {
  const memberships = await app.db.system.listMemberships(user.userId);
  const selected = selectedAgencyId(app, request.headers.get('cookie'));
  const active = memberships.find((m) => m.agencyId === selected) ?? memberships[0];
  return json({
    user: { id: user.userId, email: user.email, emailVerified: user.emailVerified },
    memberships: memberships.map((m) => ({
      agencyId: m.agencyId,
      agencyName: m.agencyName,
      role: m.role,
    })),
    activeAgencyId: active?.agencyId ?? null,
  });
});

// Every other method: a JSON 405 with Allow, a request id and a log line (see unsupportedMethods).
export const { POST, PUT, PATCH, DELETE, OPTIONS } = unsupportedMethods('/api/me', ['GET']);
