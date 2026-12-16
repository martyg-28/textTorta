import { isAuthError } from '@texttorta/core';
import { flowCookie, hasDuplicateFlowCookie } from '../../../../lib/auth';
import { publicRoute, redirectTo, unsupportedMethods } from '../../../../lib/http';

export const dynamic = 'force-dynamic';

/** Start sign-in: PKCE, state and nonce in a sealed short-lived cookie, then to the identity provider. */
export const GET = publicRoute({ route: '/api/auth/login' }, async ({ app, request }) => {
  // A flow cookie sent twice cannot be told apart from a planted one: fail closed instead of starting a flow
  // the callback would then have to refuse.
  if (hasDuplicateFlowCookie(app, request.headers.get('cookie'))) {
    return redirectTo('/?error=signin_failed', { status: 302 });
  }
  const returnTo = new URL(request.url).searchParams.get('returnTo');
  try {
    const started = await app.oidc.startAuthorization(returnTo);
    return redirectTo(started.url, { status: 302, cookies: [flowCookie(app, started.flowCookie)] });
  } catch (error) {
    if (isAuthError(error)) return redirectTo('/?error=provider_unavailable', { status: 302 });
    throw error;
  }
});

// Every other method: a JSON 405 with Allow, a request id and a log line (see unsupportedMethods).
export const { POST, PUT, PATCH, DELETE, OPTIONS } = unsupportedMethods('/api/auth/login', ['GET']);
