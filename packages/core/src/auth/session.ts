import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isUuid } from '../db/pools';
import { safeReturnPath } from './redirect';
import { open, seal } from './sealed';

/** Sessions last 8 hours from sign-in; there is no sliding renewal. */
export const SESSION_TTL_SECONDS = 8 * 60 * 60;
/** The sign-in flow (PKCE verifier, state, nonce) must be finished within 10 minutes. */
export const FLOW_TTL_SECONDS = 10 * 60;

const SESSION_PURPOSE = 'session';
const FLOW_PURPOSE = 'oidc-flow';

export interface Session {
  userId: string;
  /** Unix seconds. */
  expiresAt: number;
  /** Issue time in Unix milliseconds (sessions sealed before it existed fall back to iat * 1000). */
  issuedAtMs: number;
}

const nowSeconds = (now: Date): number => Math.floor(now.getTime() / 1000);

/**
 * The value of the session cookie: the user id and the expiry, sealed. Nothing else is in it (no email, role,
 * agency or token); roles and agencies are read from the database on every request.
 */
export function createSession(secret: string, userId: string, now: Date = new Date()): string {
  const iat = nowSeconds(now);
  return seal(
    { uid: userId, iat, iatMs: now.getTime(), exp: iat + SESSION_TTL_SECONDS },
    secret,
    SESSION_PURPOSE,
  );
}

/** How far ahead of the reading clock an issue time may be by default (clock skew between servers). */
export const DEFAULT_ISSUE_SKEW_SECONDS = 60;

/**
 * The session, or null when the value is missing, forged, altered, sealed with another secret or expired.
 * `maxIssueSkewSeconds` is how far in the future of `now` the sealed issue time may lie. The web app issues
 * sessions on the DATABASE clock and reads them on its own, so it passes a limit well above any realistic
 * clock difference (a fixed 60 seconds here would lock everybody out of a deployment whose database clock runs
 * a minute ahead); the sign-out cut-off itself is compared on the database clock alone.
 */
export function readSession(
  value: string | undefined,
  secret: string | readonly string[],
  now: Date = new Date(),
  maxIssueSkewSeconds: number = DEFAULT_ISSUE_SKEW_SECONDS,
): Session | null {
  if (value === undefined || value === '') return null;
  const payload = open(value, secret, SESSION_PURPOSE);
  if (payload === null) return null;
  const { uid, iat, exp, iatMs } = payload;
  if (!isUuid(uid) || typeof iat !== 'number' || typeof exp !== 'number') return null;
  if (!Number.isInteger(iat) || !Number.isInteger(exp)) return null;
  if (
    exp - iat > SESSION_TTL_SECONDS ||
    exp <= nowSeconds(now) ||
    iat > nowSeconds(now) + maxIssueSkewSeconds
  ) {
    return null;
  }
  // iatMs is finer than iat (so a sign-in right after a sign-out is not mistaken for the old session) and
  // must agree with it; a missing or inconsistent value falls back to the coarse one.
  const issuedAtMs =
    typeof iatMs === 'number' && Number.isInteger(iatMs) && Math.floor(iatMs / 1000) === iat
      ? iatMs
      : iat * 1000;
  return { userId: uid.toLowerCase(), expiresAt: exp, issuedAtMs };
}

export interface FlowState {
  state: string;
  nonce: string;
  codeVerifier: string;
  /** A same-origin relative path (see safeReturnPath). */
  returnTo: string;
}

/** 32 random bytes, base64url: the length OAuth recommends for state, nonce and the PKCE verifier. */
export const randomToken = (): string => randomBytes(32).toString('base64url');

/** PKCE S256 challenge for a verifier. */
export const pkceChallenge = (verifier: string): string =>
  createHash('sha256').update(verifier, 'ascii').digest('base64url');

export function createFlow(secret: string, flow: FlowState, now: Date = new Date()): string {
  return seal({ ...flow, exp: nowSeconds(now) + FLOW_TTL_SECONDS }, secret, FLOW_PURPOSE);
}

/** The sign-in flow state from its cookie, or null when missing, altered or older than 10 minutes. */
export function readFlow(
  value: string | undefined,
  secret: string | readonly string[],
  now: Date = new Date(),
): FlowState | null {
  if (value === undefined || value === '') return null;
  const p = open(value, secret, FLOW_PURPOSE);
  if (p === null) return null;
  const { state, nonce, codeVerifier, returnTo, exp } = p;
  if (
    typeof state !== 'string' ||
    typeof nonce !== 'string' ||
    typeof codeVerifier !== 'string' ||
    typeof returnTo !== 'string' ||
    typeof exp !== 'number' ||
    exp <= nowSeconds(now)
  ) {
    return null;
  }
  return { state, nonce, codeVerifier, returnTo: safeReturnPath(returnTo) };
}

/** Constant-time string comparison (false for different lengths). */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}
