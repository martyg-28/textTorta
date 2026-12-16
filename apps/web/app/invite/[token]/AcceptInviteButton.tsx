'use client';

import { useState } from 'react';
import { api, handle } from '../../_components/api';

export function AcceptInviteButton({ token }: { token: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div>
      <button
        type="button"
        disabled={busy}
        aria-describedby={error === null ? undefined : 'accept-error'}
        onClick={handle(async () => {
          setBusy(true);
          setError(null);
          const result = await api('POST', '/api/invites/accept', { token });
          if (result.ok) {
            window.location.assign('/team');
            return;
          }
          setError(result.message);
          setBusy(false);
        })}
      >
        Accept invitation
      </button>
      {error === null ? null : (
        <p id="accept-error" role="alert" className="error">
          {error}
        </p>
      )}
    </div>
  );
}
