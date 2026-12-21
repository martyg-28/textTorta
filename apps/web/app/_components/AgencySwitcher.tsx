'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { api, handle } from './api';

export interface SwitcherAgency {
  agencyId: string;
  agencyName: string;
}

export function AgencySwitcher({
  agencies,
  activeAgencyId,
}: {
  agencies: SwitcherAgency[];
  activeAgencyId: string;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  return (
    <div>
      <label htmlFor="agency-switcher">Agency</label>
      <select
        id="agency-switcher"
        value={activeAgencyId}
        aria-describedby={error === null ? undefined : 'agency-switcher-error'}
        onChange={handle(async (event) => {
          setError(null);
          const result = await api('POST', '/api/session/agency', { agencyId: event.target.value });
          if (result.ok) router.refresh();
          else setError(result.message);
        })}
      >
        {agencies.map((a) => (
          <option key={a.agencyId} value={a.agencyId}>
            {a.agencyName}
          </option>
        ))}
      </select>
      {error === null ? null : (
        <p id="agency-switcher-error" role="alert" className="error">
          {error}
        </p>
      )}
    </div>
  );
}
