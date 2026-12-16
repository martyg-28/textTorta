import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { makeTeam, type Team } from '../../../packages/core/test/helpers';
import { call, errorOf, startHarness, type ApiHarness, type CallResult } from './harness';
import { POST as searchPost } from '../app/api/agencies/[agencyId]/contacts/search/route';

let h: ApiHarness;
let team: Team;

beforeAll(async () => {
  h = await startHarness({ env: { SEARCH_STATEMENT_TIMEOUT_MS: '5' } });
  team = await makeTeam(h.db, h.t.ownerUrl, 'search-timeout');
  const c = new pg.Client({ connectionString: h.t.ownerUrl });
  await c.connect();
  try {
    await c.query(
      `insert into contacts (agency_id, phone_e164, first_name, source, created_by, created_at)
       select $1, '+1212' || (220 + n / 10000)::text || lpad((n % 10000)::text, 4, '0'),
              'Zed' || n, 'manual', $2, clock_timestamp() - make_interval(secs => n)
         from generate_series(1, 30000) n`,
      [team.agencyId, team.owner.userId],
    );
  } finally {
    await c.end();
  }
});

afterAll(async () => {
  await h.close();
});

const search = (body: unknown): Promise<CallResult> =>
  call(searchPost, `/api/agencies/${team.agencyId}/contacts/search`, {
    method: 'POST',
    cookie: h.cookieFor(team.owner.userId),
    params: { agencyId: team.agencyId },
    body,
  });

describe('F2: a search past its timeout is an HTTP 503', () => {
  it('F2: answers 503 search_timeout without Retry-After, no data, and logs only the fixed vocabulary', async () => {
    const res = await search({ q: 'zed' });
    expect([res.status, errorOf(res).code]).toEqual([503, 'search_timeout']);
    // Fix 3: no Retry-After. The same search would run into the same limit; the message asks for a more
    // specific one instead (as for database_timeout).
    expect(res.headers.get('retry-after')).toBeNull();
    expect(res.text).not.toMatch(/contacts|zed|statement|timeout\b.*postgres/i);
    expect(res.json).not.toHaveProperty('items');
    const lines = h.logs.filter((l) => l.error_code === 'search_timeout');
    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.stringify(lines)).not.toMatch(/zed/i);
  });
});
