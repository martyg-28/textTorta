'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { api, handle } from '../_components/api';

interface Props {
  agencyId: string;
  userId: string;
  email: string;
  role: 'owner' | 'admin' | 'agent';
  canChangeRole: boolean;
  canRemove: boolean;
  canGrantOwner: boolean;
}

/**
 * Role change and removal for one member. These controls are only rendered for roles the permission matrix
 * allows, but that is a convenience: the API and the database enforce the same rules.
 */
export function MemberControls({
  agencyId,
  userId,
  email,
  role,
  canChangeRole,
  canRemove,
  canGrantOwner,
}: Props) {
  const router = useRouter();
  const [selected, setSelected] = useState(role);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const base = `/api/agencies/${agencyId}/members/${userId}`;
  const errorId = `member-error-${userId}`;

  async function save(): Promise<void> {
    setBusy(true);
    setError(null);
    const result = await api('PATCH', base, { role: selected });
    setBusy(false);
    if (result.ok) router.refresh();
    else setError(result.message);
  }

  async function remove(): Promise<void> {
    setBusy(true);
    setError(null);
    const result = await api('DELETE', base);
    setBusy(false);
    setConfirming(false);
    if (result.ok) router.refresh();
    else setError(result.message);
  }

  return (
    <div>
      <div className="actions">
        {canChangeRole ? (
          <>
            <select
              id={`role-${userId}`}
              aria-label={`Role for ${email}`}
              value={selected}
              onChange={(e) => setSelected(e.target.value as Props['role'])}
              aria-describedby={error === null ? undefined : errorId}
            >
              <option value="agent">Agent</option>
              <option value="admin">Admin</option>
              {canGrantOwner || role === 'owner' ? <option value="owner">Owner</option> : null}
            </select>
            <button
              type="button"
              className="secondary"
              disabled={busy || selected === role}
              onClick={handle(save)}
              aria-label={`Change role for ${email}`}
            >
              Change role
            </button>
          </>
        ) : null}
        {canRemove ? (
          confirming ? (
            <>
              <button type="button" className="danger" disabled={busy} onClick={handle(remove)}>
                Confirm remove {email}
              </button>
              <button type="button" className="secondary" onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </>
          ) : (
            <button
              type="button"
              className="danger"
              onClick={() => setConfirming(true)}
              aria-label={`Remove ${email}`}
            >
              Remove
            </button>
          )
        ) : null}
      </div>
      {error === null ? null : (
        <p id={errorId} role="alert" className="error">
          {error}
        </p>
      )}
    </div>
  );
}
