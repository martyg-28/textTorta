import type { ReactNode } from 'react';
import type { Viewer } from '../../lib/viewer';
import { AgencySwitcher } from './AgencySwitcher';
import { SignOutButton } from './SignOutButton';

/**
 * The frame of every signed-in page: the persistent messaging banner, the agency switcher when the user
 * has several agencies, who is signed in, and sign-out. The banner shows while the live-send gate is closed
 * (LIVE_SENDING_ENABLED and the agency's sending_approved, both off by default).
 */
export function Shell({ viewer, children }: { viewer: Viewer; children: ReactNode }) {
  const { active, memberships, user } = viewer;
  const liveOff = viewer.gate === null || viewer.gate.holdReason !== null;
  return (
    <>
      {liveOff ? (
        <div className="banner" role="status" data-testid="live-messaging-banner">
          {active === null
            ? 'Live messaging is disabled: no agency is selected.'
            : 'Live messaging is disabled for this agency.'}
        </div>
      ) : null}
      <header className="topbar">
        <a className="brand" href="/">
          TextTorta
        </a>
        {active === null ? null : (
          <nav aria-label="Main" className="nav">
            <a href="/inbox">Inbox</a>
            <a href="/numbers">Numbers</a>
            <a href="/team">Team</a>
            <a href="/contacts">Contacts</a>
          </nav>
        )}
        <div className="tools">
          {memberships.length > 1 && active !== null ? (
            <AgencySwitcher agencies={memberships} activeAgencyId={active.id} />
          ) : null}
          <span className="muted" data-testid="signed-in-as">
            Signed in as {user.email}
          </span>
          <SignOutButton />
        </div>
      </header>
      <main>{children}</main>
    </>
  );
}
