import { AuthError } from '@texttorta/core';
import { clearSessionCookies } from '../../../../lib/auth';
import { json, publicRoute, redirectTo } from '../../../../lib/http';

export const dynamic = 'force-dynamic';

/**
 * Sign out: clear the session and selected-agency cookies, then go to the identity provider's end-session
 * endpoint when it advertises one, otherwise to the landing page. A script (`Accept: application/json`)
 * gets `{ redirectTo }`; a form post gets a 303. State-changing, so the Origin check applies.
 */
export const POST = publicRoute({ route: '/api/auth/logout' }, async ({ app, request }) => {
  let destination = '/';
  try {
    destination = (await app.oidc.endSessionUrl(app.auth.appBaseUrl)) ?? '/';
  } catch (error) {
    // The provider being down must not stop the local sign-out.
    if (!(error instanceof AuthError)) throw error;
  }
  const cookies = clearSessionCookies(app);
  if ((request.headers.get('accept') ?? '').includes('application/json')) {
    return json({ redirectTo: destination }, { cookies });
  }
  return redirectTo(destination, { status: 303, cookies });
});
