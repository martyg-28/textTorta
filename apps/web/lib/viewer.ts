import {
  getAgency,
  getGate,
  isDomainError,
  type AgencyView,
  type Gate,
  type MembershipSummary,
} from '@texttorta/core';
import { headers } from 'next/headers';
import { getApp, withInFlight, type App } from './app';
import { authenticate, selectedAgencyId, type SessionUser } from './auth';

export interface Viewer {
  app: App;
  user: SessionUser;
  memberships: MembershipSummary[];
  /** The active agency with the viewer's role and the live-sending flag, read from the database now. */
  active: AgencyView | null;
  /** The live-send gate of the active agency; null when there is no active agency. */
  gate: Gate | null;
  /**
   * The browser still names an agency (selected earlier) that the user cannot use now, and they have no
   * other: removed from it, or the cookie was forged. Pages then answer 403.
   */
  lostAccess: boolean;
}

/**
 * The signed-in user for a server-rendered page, or null. Everything is read from the database for this
 * request: the session cookie only names the user. The selected-agency cookie is a hint that must match a
 * current membership.
 */
export function getViewer(): Promise<Viewer | null> {
  // Counted as in flight: a shutdown drain does not close the pools between the queries below.
  return withInFlight(readViewer);
}

async function readViewer(): Promise<Viewer | null> {
  const app = await getApp();
  const cookieHeader = (await headers()).get('cookie');
  const user = await authenticate(app, cookieHeader);
  if (user === null) return null;
  const memberships = await app.db.system.listMemberships(user.userId);
  const selected = selectedAgencyId(app, cookieHeader);
  const chosen = memberships.find((m) => m.agencyId === selected) ?? memberships[0];
  let active: AgencyView | null = null;
  let gate: Gate | null = null;
  if (chosen !== undefined) {
    try {
      const actor = { userId: user.userId, agencyId: chosen.agencyId };
      active = await getAgency(app.db, actor);
      gate = await getGate(app.db, actor, app.messaging);
    } catch (error) {
      // Removed between the two reads: treated as no access to that agency.
      if (!(isDomainError(error) && error.code === 'forbidden')) throw error;
      active = null;
    }
  }
  return {
    app,
    user,
    memberships,
    active,
    gate,
    lostAccess: active === null && selected !== null && memberships.length === 0,
  };
}
