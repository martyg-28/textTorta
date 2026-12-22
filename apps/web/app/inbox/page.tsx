import { isDomainError, listMembers } from '@texttorta/core';
import { forbidden, redirect } from 'next/navigation';
import { Shell } from '../_components/Shell';
import { withInFlight } from '../../lib/app';
import { getViewer } from '../../lib/viewer';
import { InboxView } from './InboxView';

export const dynamic = 'force-dynamic';

export default async function InboxPage() {
  const viewer = await getViewer();
  if (viewer === null) redirect('/');
  if (viewer.active === null && !viewer.lostAccess && viewer.memberships.length === 0) {
    redirect('/onboarding');
  }
  const { active, gate } = viewer;
  if (active === null || gate === null) forbidden();
  const members = await withInFlight(async () => {
    try {
      return await listMembers(viewer.app.db, { userId: viewer.user.userId, agencyId: active.id });
    } catch (error) {
      // Removed between the viewer lookup and now.
      if (isDomainError(error) && error.code === 'forbidden') return null;
      throw error;
    }
  });
  if (members === null) forbidden();

  return (
    <Shell viewer={viewer}>
      <h1>Inbox</h1>
      <InboxView
        key={active.id}
        agencyId={active.id}
        userId={viewer.user.userId}
        role={active.role}
        members={members.map((m) => ({ userId: m.userId, email: m.email }))}
        holdReason={gate.holdReason}
        sandbox={gate.provider === 'sandbox'}
      />
    </Shell>
  );
}
