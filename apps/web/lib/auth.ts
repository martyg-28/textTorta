import {
  AGENCY_COOKIE,
  FLOW_COOKIE,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  clearCookie,
  isUuid,
  parseCookies,
  readSession,
  serializeCookie,
  verificationSecrets,
} from '@texttorta/core';
import type { App } from './app';

export interface SessionUser {
  userId: string;
  email: string;
  emailVerified: boolean;
}

/**
 * Who the request is from: the session cookie must be intact and unexpired (sealed with SESSION_SECRET),
 * and the user must still exist. Null otherwise, for every kind of failure alike. Role and agency are NOT
 * read from the session: they come from the database inside withTenant.
 */
export async function authenticate(
  app: App,
  cookieHeader: string | null,
): Promise<SessionUser | null> {
  const jar = parseCookies(cookieHeader);
  const session = readSession(jar.get(SESSION_COOKIE), verificationSecrets(app.auth));
  if (session === null) return null;
  return app.db.system.getUser(session.userId);
}

/** The agency the browser last selected, if the cookie holds a UUID. Only a hint: it is re-verified. */
export function selectedAgencyId(cookieHeader: string | null): string | null {
  const value = parseCookies(cookieHeader).get(AGENCY_COOKIE);
  return isUuid(value) ? value.toLowerCase() : null;
}

export const sessionCookie = (app: App, value: string): string =>
  serializeCookie(SESSION_COOKIE, value, {
    maxAge: SESSION_TTL_SECONDS,
    path: '/',
    secure: app.auth.secureCookies,
  });

export const agencyCookie = (app: App, agencyId: string): string =>
  serializeCookie(AGENCY_COOKIE, agencyId, {
    maxAge: SESSION_TTL_SECONDS,
    path: '/',
    secure: app.auth.secureCookies,
  });

export const flowCookie = (app: App, value: string): string =>
  serializeCookie(FLOW_COOKIE, value, {
    maxAge: 600,
    path: '/api/auth',
    secure: app.auth.secureCookies,
  });

export const clearSessionCookies = (app: App): string[] => [
  clearCookie(SESSION_COOKIE, '/', app.auth.secureCookies),
  clearCookie(AGENCY_COOKIE, '/', app.auth.secureCookies),
];

export const clearAgencyCookie = (app: App): string =>
  clearCookie(AGENCY_COOKIE, '/', app.auth.secureCookies);

export const clearFlowCookie = (app: App): string =>
  clearCookie(FLOW_COOKIE, '/api/auth', app.auth.secureCookies);
