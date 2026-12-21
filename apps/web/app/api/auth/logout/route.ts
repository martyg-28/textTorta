import { isAuthError, parseCookies, readSession, verificationSecrets } from '@texttorta/core';
import {
  SESSION_ISSUE_SKEW_SECONDS,
  clearSessionCookies,
  sessionCookieName,
} from '../../../../lib/auth';
import { json, publicRoute, redirectTo, unsupportedMethods } from '../../../../lib/http';

export const dynamic = 'force-dynamic';

/**
 * Sign out: revoke every session of the user (users.sessions_valid_after, so a copy of the cookie on another
 * device stops working at once), clear the session and selected-agency cookies, then go to the identity provider's end-session
 * endpoint when it advertises one, otherwise to the landing page. A script (`Accept: application/json`)
 * gets `{ redirectTo }`; a form post gets a 303. State-changing, so the Origin check applies.
 */
export const POST = publicRoute({ route: '/api/auth/logout' }, async ({ app, request }) => {
  // Every session cookie the request carries is ended (a duplicated cookie is not a reason to leave one valid).
  const secrets = verificationSecrets(app.auth);
  // The latest issue time of the session cookies presented for each user (sent for the record: the database
  // sets the cut-off to its own clock, which is never earlier than a session it issued).
  const issued = new Map<string, number>();
  for (const value of parseCookies(request.headers.get('cookie')).all(sessionCookieName(app))) {
    const session = readSession(value, secrets, new Date(), SESSION_ISSUE_SKEW_SECONDS);
    if (session !== null) {
      issued.set(session.userId, Math.max(issued.get(session.userId) ?? 0, session.issuedAtMs));
    }
  }
  // A database failure is not swallowed: reporting "signed out" while the old cookie still works would be a lie.
  for (const [userId, issuedAtMs] of issued) await app.db.system.revokeSessions(userId, issuedAtMs);
  let destination = '/';
  try {
    destination = (await app.oidc.endSessionUrl(app.auth.appBaseUrl)) ?? '/';
  } catch (error) {
    // The provider being down must not stop the local sign-out.
    if (!isAuthError(error)) throw error;
  }
  const cookies = clearSessionCookies(app);
  if ((request.headers.get('accept') ?? '').includes('application/json')) {
    return json({ redirectTo: destination }, { cookies });
  }
  return redirectTo(destination, { status: 303, cookies });
});

// Every other method: a JSON 405 with Allow, a request id and a log line (see unsupportedMethods).
export const { GET, PUT, PATCH, DELETE, HEAD, OPTIONS } = unsupportedMethods('/api/auth/logout', [
  'POST',
]);
