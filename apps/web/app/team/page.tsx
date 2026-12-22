import { can, isDomainError, listMembers, listPendingInvites, type Role } from '@texttorta/core';
import { forbidden, redirect } from 'next/navigation';
import { Shell } from '../_components/Shell';
import { withInFlight } from '../../lib/app';
import { getViewer } from '../../lib/viewer';
import { InviteForm } from './InviteForm';
import { MemberControls } from './MemberControls';
import { RevokeInviteButton } from './RevokeInviteButton';

export const dynamic = 'force-dynamic';

const ROLE_LABEL: Readonly<Record<Role, string>> = {
  owner: 'Owner',
  admin: 'Admin',
  agent: 'Agent',
};

async function loadTeam(viewer: NonNullable<Awaited<ReturnType<typeof getViewer>>>) {
  const active = viewer.active;
  if (active === null) return null;
  const actor = { userId: viewer.user.userId, agencyId: active.id };
  try {
    const members = await listMembers(viewer.app.db, actor);
    const invites = can(active.role, 'member.invite')
      ? await listPendingInvites(viewer.app.db, actor)
      : [];
    return { members, invites };
  } catch (error) {
    // Removed between the viewer lookup and now: same answer as for any other outsider.
    if (isDomainError(error) && error.code === 'forbidden') return null;
    throw error;
  }
}

export default async function TeamPage() {
  const viewer = await getViewer();
  if (viewer === null) redirect('/');
  if (viewer.active === null && !viewer.lostAccess && viewer.memberships.length === 0) {
    redirect('/onboarding');
  }
  const team = await withInFlight(() => loadTeam(viewer));
  if (viewer.active === null || team === null) forbidden();
  const { active } = viewer;
  const { members, invites } = team;
  const canManage = can(active.role, 'member.invite');
  const canChangeRoles = can(active.role, 'member.change_role');
  const canRemove = can(active.role, 'member.remove');
  const isOwner = can(active.role, 'agency.transfer_ownership');
  const showActions = canChangeRoles || canRemove;

  return (
    <Shell viewer={viewer}>
      <h1>Team</h1>
      <p>
        <strong data-testid="agency-name">{active.name}</strong> ·{' '}
        <span className="badge" data-testid="your-role">
          Your role: {ROLE_LABEL[active.role]}
        </span>
      </p>

      <section aria-labelledby="members-heading" className="card">
        <h2 id="members-heading">Members</h2>
        <table>
          <caption className="muted">People with access to {active.name}</caption>
          <thead>
            <tr>
              <th scope="col">Email</th>
              <th scope="col">Role</th>
              {showActions ? <th scope="col">Actions</th> : null}
            </tr>
          </thead>
          <tbody>
            {members.map((m) => {
              const isSelf = m.userId === viewer.user.userId;
              // An admin cannot touch an owner, and nobody changes their own role or removes themselves here.
              const targetsOwner = m.role === 'owner';
              const mayChange = canChangeRoles && !isSelf && (!targetsOwner || isOwner);
              const mayRemove =
                canRemove && !isSelf && (!targetsOwner || can(active.role, 'member.remove_owner'));
              return (
                <tr key={m.userId} data-testid="member-row">
                  <td>
                    {m.email}
                    {isSelf ? <span className="muted"> (you)</span> : null}
                    {m.emailVerified ? null : (
                      <>
                        {' '}
                        <span
                          className="badge unverified"
                          data-testid="unverified-badge"
                          title="The identity provider has not verified this email address"
                        >
                          unverified
                        </span>
                      </>
                    )}
                  </td>
                  <td>{ROLE_LABEL[m.role]}</td>
                  {showActions ? (
                    <td>
                      {mayChange || mayRemove ? (
                        <MemberControls
                          agencyId={active.id}
                          userId={m.userId}
                          email={m.email}
                          role={m.role}
                          canChangeRole={mayChange}
                          canRemove={mayRemove}
                          canGrantOwner={isOwner}
                        />
                      ) : null}
                    </td>
                  ) : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      {canManage ? (
        <>
          <section aria-labelledby="invite-heading" className="card">
            <h2 id="invite-heading">Invite someone</h2>
            <InviteForm agencyId={active.id} canInviteOwner={isOwner} />
          </section>

          <section aria-labelledby="pending-heading" className="card">
            <h2 id="pending-heading">Pending invitations</h2>
            {invites.length === 0 ? (
              <p className="muted">No pending invitations.</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th scope="col">Email</th>
                    <th scope="col">Role</th>
                    <th scope="col">Expires</th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {invites.map((i) => (
                    <tr key={i.id} data-testid="invite-row">
                      <td>{i.email}</td>
                      <td>{ROLE_LABEL[i.role]}</td>
                      <td>
                        <time dateTime={i.expiresAt.toISOString()}>
                          {i.expiresAt.toISOString().slice(0, 10)}
                        </time>
                      </td>
                      <td>
                        {i.role === 'owner' && !isOwner ? null : (
                          <RevokeInviteButton
                            agencyId={active.id}
                            inviteId={i.id}
                            email={i.email}
                          />
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </>
      ) : null}
    </Shell>
  );
}
