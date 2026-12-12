import { AuthError } from '@texttorta/core';
import { flowCookie } from '../../../../lib/auth';
import { publicRoute, redirectTo } from '../../../../lib/http';

export const dynamic = 'force-dynamic';

/** Start sign-in: PKCE, state and nonce in a sealed short-lived cookie, then to the identity provider. */
export const GET = publicRoute({ route: '/api/auth/login' }, async ({ app, request }) => {
  const returnTo = new URL(request.url).searchParams.get('returnTo');
  try {
    const started = await app.oidc.startAuthorization(returnTo);
    return redirectTo(started.url, { status: 302, cookies: [flowCookie(app, started.flowCookie)] });
  } catch (error) {
    if (error instanceof AuthError)
      return redirectTo('/?error=provider_unavailable', { status: 302 });
    throw error;
  }
});
