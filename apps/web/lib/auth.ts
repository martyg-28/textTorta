import {
  SESSION_TTL_SECONDS,
  clearCookie,
  cookieNames,
  flowCookiePath,
  isUuid,
  parseCookies,
  readFlow,
  readSession,
  serializeCookie,
  verificationSecrets,
} from '@texttorta/core';
import type { FlowState } from '@texttorta/core';
import type { App } from './app';

export interface SessionUser {
  userId: string;
  email: string;
  emailVerified: boolean;
}

/**
 * Sessions are issued on the database clock and read on this server's, so the sealed issue time may be ahead of
 * this server's clock by the difference between the two clocks. 10 minutes is far above what NTP leaves and far
 * below anything that matters for an 8-hour session; /api/ready warns from 30 seconds and goes 503 from 9 minutes, so
 * that a difference close to this limit is fixed rather than tolerated. An issue time further ahead than this is refused (see readSession).
 */
export const SESSION_ISSUE_SKEW_SECONDS = 10 * 60;

const namesOf = (app: App) => cookieNames(app.auth.secureCookies);

/**
 * Who the request is from: the session cookie must be intact and unexpired (sealed with SESSION_SECRET or,
 * during a rotation, SESSION_SECRET_PREVIOUS), and the user must still exist. Null otherwise, for every kind of
 * failure alike. A request that carries any of our cookies more than once is refused too: a browser sends one
 * copy per matching Domain and Path, so a duplicate means a planted cookie is shadowing (or being shadowed
 * by) the real one. Role and agency are NOT read from the session: they come from the database inside
 * withTenant.
 */
export async function authenticate(
  app: App,
  cookieHeader: string | null,
): Promise<SessionUser | null> {
  const jar = parseCookies(cookieHeader);
  if (jar.hasDuplicate()) return null;
  const session = readSession(
    jar.get(namesOf(app).session),
    verificationSecrets(app.auth),
    new Date(),
    SESSION_ISSUE_SKEW_SECONDS,
  );
  if (session === null) return null;
  const user = await app.db.system.getUser(session.userId);
  if (user === null) return null;
  // Signing out sets a cut-off for the user: a session issued at or before it is revoked on every device.
  if (session.issuedAtMs <= user.sessionsValidAfterMs) return null;
  return { userId: user.userId, email: user.email, emailVerified: user.emailVerified };
}

/** True when the request carries the sign-in flow cookie more than once. */
export const hasDuplicateFlowCookie = (app: App, cookieHeader: string | null): boolean =>
  parseCookies(cookieHeader).hasDuplicate([namesOf(app).flow]);

/** The sign-in flow state from its cookie, or null when missing, invalid or sent more than once. */
export function readFlowCookie(app: App, cookieHeader: string | null): FlowState | null {
  const jar = parseCookies(cookieHeader);
  if (jar.hasDuplicate()) return null;
  return readFlow(jar.get(namesOf(app).flow), verificationSecrets(app.auth));
}

/** The agency the browser last selected, if the cookie holds a UUID. Only a hint: it is re-verified. */
export function selectedAgencyId(app: App, cookieHeader: string | null): string | null {
  const value = parseCookies(cookieHeader).get(namesOf(app).agency);
  return isUuid(value) ? value.toLowerCase() : null;
}

export const sessionCookieName = (app: App): string => namesOf(app).session;

export const sessionCookie = (app: App, value: string): string =>
  serializeCookie(namesOf(app).session, value, {
    maxAge: SESSION_TTL_SECONDS,
    path: '/',
    secure: app.auth.secureCookies,
  });

export const agencyCookie = (app: App, agencyId: string): string =>
  serializeCookie(namesOf(app).agency, agencyId, {
    maxAge: SESSION_TTL_SECONDS,
    path: '/',
    secure: app.auth.secureCookies,
  });

export const flowCookie = (app: App, value: string): string =>
  serializeCookie(namesOf(app).flow, value, {
    maxAge: 600,
    path: flowCookiePath(app.auth.secureCookies),
    secure: app.auth.secureCookies,
  });

export const clearSessionCookies = (app: App): string[] => [
  clearCookie(namesOf(app).session, '/', app.auth.secureCookies),
  clearCookie(namesOf(app).agency, '/', app.auth.secureCookies),
];

export const clearAgencyCookie = (app: App): string =>
  clearCookie(namesOf(app).agency, '/', app.auth.secureCookies);

export const clearFlowCookie = (app: App): string =>
  clearCookie(namesOf(app).flow, flowCookiePath(app.auth.secureCookies), app.auth.secureCookies);
