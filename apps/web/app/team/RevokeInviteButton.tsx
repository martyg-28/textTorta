'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { api, handle } from '../_components/api';

export function RevokeInviteButton({
  agencyId,
  inviteId,
  email,
}: {
  agencyId: string;
  inviteId: string;
  email: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div>
      <button
        type="button"
        className="danger"
        disabled={busy}
        aria-label={`Revoke invitation for ${email}`}
        onClick={handle(async () => {
          setBusy(true);
          setError(null);
          const result = await api('DELETE', `/api/agencies/${agencyId}/invites/${inviteId}`);
          setBusy(false);
          if (result.ok) router.refresh();
          else setError(result.message);
        })}
      >
        Revoke
      </button>
      {error === null ? null : (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </div>
  );
}
