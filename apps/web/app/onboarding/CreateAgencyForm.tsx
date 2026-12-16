'use client';

import { useState, type FormEvent } from 'react';
import { AGENCY_NAME_MAX_LENGTH } from '@texttorta/core/domain';
import { api, handle } from '../_components/api';

export function CreateAgencyForm() {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name') ?? '');
    setBusy(true);
    setError(null);
    const result = await api('POST', '/api/agencies', { name });
    if (result.ok) {
      window.location.assign('/team');
      return;
    }
    setError(
      result.code === 'invalid_input'
        ? 'Enter a name with at least one visible character, up to 200 characters.'
        : result.message,
    );
    setBusy(false);
  }

  return (
    <form onSubmit={handle(submit)} className="card" noValidate>
      <div className="field">
        <label htmlFor="agency-name">Agency name</label>
        <input
          id="agency-name"
          name="name"
          type="text"
          autoComplete="organization"
          required
          maxLength={AGENCY_NAME_MAX_LENGTH}
          aria-invalid={error !== null}
          aria-describedby={
            error === null ? 'agency-name-hint' : 'agency-name-hint agency-name-error'
          }
        />
        <p id="agency-name-hint" className="hint">
          Shown to your team. You can have more than one agency.
        </p>
        {error === null ? null : (
          <p id="agency-name-error" role="alert" className="error">
            {error}
          </p>
        )}
      </div>
      <button type="submit" disabled={busy}>
        Create agency
      </button>
    </form>
  );
}
