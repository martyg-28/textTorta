import { createSession, isAuthError, isDomainError } from '@texttorta/core';
import {
  clearAgencyCookie,
  clearFlowCookie,
  readFlowCookie,
  sessionCookie,
} from '../../../../lib/auth';
import { publicRoute, redirectTo, unsupportedMethods } from '../../../../lib/http';

export const dynamic = 'force-dynamic';

/**
 * The OpenID Connect redirect target. Checks the sealed flow cookie, the `state`, the PKCE code exchange
 * and the ID token (signature, issuer, audience, expiry, nonce), then stores the user and starts the
 * session. Every failure is a redirect to the landing page with a fixed error name; nothing from the request
 * is reflected.
 */
export const GET = publicRoute(
  { route: '/api/auth/callback' },
  async ({ app, request, log, requestId }) => {
    const fail = (name: string): Response =>
      redirectTo(`/?error=${name}`, { status: 302, cookies: [clearFlowCookie(app)] });
    const url = new URL(request.url);
    if (url.searchParams.has('error')) return fail('signin_failed');
    // Missing, altered, expired, or sent twice (a planted copy): all the same refusal.
    const flow = readFlowCookie(app, request.headers.get('cookie'));
    if (flow === null) return fail('signin_expired');
    try {
      const identity = await app.oidc.completeAuthorization(
        { code: url.searchParams.get('code'), state: url.searchParams.get('state') },
        flow,
      );
      const user = await app.db.system.upsertUser(
        identity.issuer,
        identity.subject,
        identity.email,
        identity.emailVerified,
      );
      // The issue time is the database clock, or just past the sign-out cut-off when that is ahead of it
      // (users.sessions_valid_after), so a sign-in straight after a sign-out is never revoked.
      const issuedAt = new Date(await app.db.system.sessionIssueTimeMs(user.userId));
      return redirectTo(flow.returnTo, {
        status: 302,
        cookies: [
          sessionCookie(app, createSession(app.auth.sessionSecret, user.userId, issuedAt)),
          clearFlowCookie(app),
          // A selection left by a previous user of this browser must not carry over.
          clearAgencyCookie(app),
        ],
      });
    } catch (error) {
      if (isAuthError(error)) {
        log.warn('sign-in failed', { request_id: requestId, auth_error: error.code });
        return fail(
          error.code === 'provider_unavailable' ? 'provider_unavailable' : 'signin_failed',
        );
      }
      if (
        isDomainError(error) &&
        (error.code === 'invalid_email' || error.code === 'email_not_ascii')
      ) {
        return fail('email_unsupported');
      }
      throw error;
    }
  },
);

// Every other method: a JSON 405 with Allow, a request id and a log line (see unsupportedMethods).
export const { POST, PUT, PATCH, DELETE, OPTIONS } = unsupportedMethods('/api/auth/callback', [
  'GET',
]);
