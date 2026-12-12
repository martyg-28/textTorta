'use client';

import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { api } from '../_components/api';

interface InviteResponse {
  invite: { email: string; role: string };
  inviteUrl: string;
  emailDelivery: 'not_sent';
  identityProvider: 'created' | 'skipped' | 'failed';
}

export function InviteForm({
  agencyId,
  canInviteOwner,
}: {
  agencyId: string;
  canInviteOwner: boolean;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<InviteResponse | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setError(null);
    setCreated(null);
    const result = await api<InviteResponse>('POST', `/api/agencies/${agencyId}/invites`, {
      email: String(data.get('email') ?? ''),
      role: String(data.get('role') ?? ''),
    });
    setBusy(false);
    if (result.ok) {
      setCreated(result.data);
      form.reset();
      router.refresh();
    } else {
      setError(result.message);
    }
  }

  return (
    <>
      <form onSubmit={submit} noValidate>
        <div className="field">
          <label htmlFor="invite-email">Email address</label>
          <input
            id="invite-email"
            name="email"
            type="email"
            autoComplete="off"
            required
            aria-invalid={error !== null}
            aria-describedby={error === null ? undefined : 'invite-error'}
          />
        </div>
        <div className="field">
          <label htmlFor="invite-role">Role</label>
          <select id="invite-role" name="role" defaultValue="agent">
            <option value="agent">Agent</option>
            <option value="admin">Admin</option>
            {canInviteOwner ? <option value="owner">Owner</option> : null}
          </select>
        </div>
        {error === null ? null : (
          <p id="invite-error" role="alert" className="error">
            {error}
          </p>
        )}
        <button type="submit" disabled={busy}>
          Create invitation
        </button>
      </form>
      {created === null ? null : (
        <div className="card" role="status" data-testid="invite-result">
          <p>
            <strong>Invitation created for {created.invite.email}.</strong> Email delivery is not
            implemented yet: nothing has been sent. Copy this link and send it to them yourself. It
            is shown only once and cannot be recovered; revoke the invitation and create a new one
            if you lose it.
          </p>
          <label htmlFor="invite-link">Invitation link</label>
          <input
            id="invite-link"
            className="link"
            type="text"
            readOnly
            value={created.inviteUrl}
            onFocus={(e) => e.currentTarget.select()}
          />
          {created.identityProvider === 'failed' ? (
            <p className="error">
              The identity provider could not create an account for this address. The link still
              works for someone who already has an account.
            </p>
          ) : null}
        </div>
      )}
    </>
  );
}
