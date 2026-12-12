import { redirect } from 'next/navigation';
import { Shell } from '../_components/Shell';
import { getViewer } from '../../lib/viewer';
import { CreateAgencyForm } from './CreateAgencyForm';

export const dynamic = 'force-dynamic';

export default async function OnboardingPage() {
  const viewer = await getViewer();
  if (viewer === null) redirect('/');
  if (viewer.memberships.length > 0) redirect('/team');
  return (
    <Shell viewer={viewer}>
      <h1>Create your agency</h1>
      <p>
        You are not a member of any agency yet. Create one and you become its owner, or open an
        invitation link from an agency owner to join theirs.
      </p>
      <CreateAgencyForm />
    </Shell>
  );
}
