import { can, isDomainError, listNumbers } from '@texttorta/core';
import { forbidden, redirect } from 'next/navigation';
import { Shell } from '../_components/Shell';
import { withInFlight } from '../../lib/app';
import { getViewer } from '../../lib/viewer';
import { NumberSearch } from './NumberSearch';

export const dynamic = 'force-dynamic';

const STATUS_TEXT = {
  ordering: 'Order outcome unknown',
  pending: 'Pending at the provider',
  active: 'Active',
  failed: 'Order failed',
} as const;

export default async function NumbersPage() {
  const viewer = await getViewer();
  if (viewer === null) redirect('/');
  if (viewer.active === null && !viewer.lostAccess && viewer.memberships.length === 0) {
    redirect('/onboarding');
  }
  const { active, gate } = viewer;
  if (active === null || gate === null) forbidden();
  const numbers = await withInFlight(async () => {
    try {
      return await listNumbers(viewer.app.db, { userId: viewer.user.userId, agencyId: active.id });
    } catch (error) {
      if (isDomainError(error) && error.code === 'forbidden') return null;
      throw error;
    }
  });
  if (numbers === null) forbidden();

  return (
    <Shell viewer={viewer}>
      <h1>Numbers</h1>
      <section aria-labelledby="owned-heading" className="card">
        <h2 id="owned-heading">Your numbers</h2>
        {numbers.length === 0 ? (
          <p className="muted">No numbers yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col">Number</th>
                <th scope="col">Status</th>
                <th scope="col">Provider</th>
              </tr>
            </thead>
            <tbody>
              {numbers.map((n) => (
                <tr key={n.id} data-testid="number-row">
                  <td>{n.e164}</td>
                  <td>{STATUS_TEXT[n.status]}</td>
                  <td>{n.provider === 'sandbox' ? 'Sandbox (not a real number)' : 'Telnyx'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {!can(active.role, 'number.provision') ? (
        <p className="muted">Only owners and admins can order numbers.</p>
      ) : gate.provider === null ? (
        <p className="notice">No messaging provider is configured, so numbers cannot be ordered.</p>
      ) : (
        <section aria-labelledby="search-heading" className="card">
          <h2 id="search-heading">Order a number</h2>
          <NumberSearch agencyId={active.id} />
        </section>
      )}
    </Shell>
  );
}
