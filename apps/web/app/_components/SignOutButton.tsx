'use client';

import { useState } from 'react';
import { api } from './api';

export function SignOutButton() {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="secondary"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        const result = await api<{ redirectTo: string }>('POST', '/api/auth/logout');
        window.location.assign(result.ok ? result.data.redirectTo : '/');
      }}
    >
      Sign out
    </button>
  );
}
