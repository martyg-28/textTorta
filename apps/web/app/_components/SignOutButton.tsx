'use client';

import { useState } from 'react';
import { api, handle } from './api';

export function SignOutButton() {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <>
      {failed ? (
        <span role="alert" className="error">
          Could not sign out. Try again.
        </span>
      ) : null}
      <button
        type="button"
        className="secondary"
        disabled={busy}
        onClick={handle(async () => {
          setBusy(true);
          setFailed(false);
          const result = await api<{ redirectTo: string }>('POST', '/api/auth/logout');
          if (!result.ok) {
            // The session was not revoked: say so instead of pretending to be signed out.
            setBusy(false);
            setFailed(true);
            return;
          }
          window.location.assign(result.data.redirectTo);
        })}
      >
        Sign out
      </button>
    </>
  );
}
