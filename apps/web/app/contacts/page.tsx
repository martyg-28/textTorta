import { US_REGIONS, can, isDomainError, listContacts } from '@texttorta/core';
import { forbidden, redirect } from 'next/navigation';
import { Shell } from '../_components/Shell';
import { contactJson } from '../../lib/contacts';
import { getViewer } from '../../lib/viewer';
import { ContactsView } from './ContactsView';

export const dynamic = 'force-dynamic';

export default async function ContactsPage() {
  const viewer = await getViewer();
  if (viewer === null) redirect('/');
  if (viewer.active === null && !viewer.lostAccess && viewer.memberships.length === 0) {
    redirect('/onboarding');
  }
  if (viewer.active === null) forbidden();
  const { active } = viewer;
  let page;
  try {
    page = await listContacts(
      viewer.app.db,
      { userId: viewer.user.userId, agencyId: active.id },
      { limit: 25 },
    );
  } catch (error) {
    // Removed between the viewer lookup and now: same answer as for any other outsider.
    if (isDomainError(error) && error.code === 'forbidden') forbidden();
    throw error;
  }
  return (
    <Shell viewer={viewer}>
      <h1>Contacts</h1>
      <p className="muted">
        People and numbers {active.name} keeps on file. A contact on this list has no consent
        recorded and cannot be messaged.
      </p>
      <ContactsView
        agencyId={active.id}
        canWrite={can(active.role, 'contact.write')}
        regions={[...US_REGIONS]}
        initial={{
          contacts: page.contacts.map(contactJson),
          hasMore: page.hasMore,
          nextCursor: page.nextCursor,
          truncated: page.truncated,
        }}
      />
    </Shell>
  );
}
