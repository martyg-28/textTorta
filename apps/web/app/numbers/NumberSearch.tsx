'use client';

import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { api, handle } from '../_components/api';

interface Available {
  e164: string;
  region: string | null;
  monthlyCost: { amountMicros: number; currency: string } | null;
}

export function NumberSearch({ agencyId }: { agencyId: string }) {
  const router = useRouter();
  const [results, setResults] = useState<Available[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function search(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const areaCode = String(new FormData(event.currentTarget).get('areaCode') ?? '');
    setBusy(true);
    setError(null);
    setResults(null);
    const result = await api<{ numbers: Available[] }>(
      'GET',
      `/api/agencies/${agencyId}/numbers/available?areaCode=${encodeURIComponent(areaCode)}`,
    );
    setBusy(false);
    if (result.ok) setResults(result.data.numbers);
    else setError(result.message);
  }

  async function order(number: string): Promise<void> {
    setBusy(true);
    setError(null);
    const result = await api('POST', `/api/agencies/${agencyId}/numbers`, { number });
    setBusy(false);
    if (result.ok) setResults(null);
    else setError(result.message);
    router.refresh();
  }

  return (
    <>
      <form onSubmit={handle(search)} noValidate>
        <div className="field">
          <label htmlFor="area-code">Area code</label>
          <input id="area-code" name="areaCode" type="text" inputMode="numeric" maxLength={3} />
        </div>
        <button type="submit" disabled={busy}>
          Search
        </button>
      </form>
      {error === null ? null : (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {results === null ? null : results.length === 0 ? (
        <p className="muted">No numbers available in that area code.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Number</th>
              <th scope="col">Region</th>
              <th scope="col">Quoted monthly price</th>
              <th scope="col">Action</th>
            </tr>
          </thead>
          <tbody>
            {results.map((n) => (
              <tr key={n.e164} data-testid="available-row">
                <td>{n.e164}</td>
                <td>{n.region ?? ''}</td>
                <td>
                  {n.monthlyCost === null
                    ? 'Not quoted'
                    : `${(n.monthlyCost.amountMicros / 1_000_000).toFixed(2)} ${n.monthlyCost.currency}`}
                </td>
                <td>
                  <button type="button" disabled={busy} onClick={handle(() => order(n.e164))}>
                    Order
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
