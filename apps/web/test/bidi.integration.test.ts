import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeTeam, type Team } from '../../../packages/core/test/helpers';
import { call, errorOf, startHarness, type ApiHarness } from './harness';
import { PATCH as agencyPatch } from '../app/api/agencies/[agencyId]/route';
import { POST as agenciesPost } from '../app/api/agencies/route';

let h: ApiHarness;
let team: Team;

beforeAll(async () => {
  h = await startHarness();
  team = await makeTeam(h.db, h.t.ownerUrl, 'bidi');
});

afterAll(async () => {
  await h.close();
});

const BIDI: [string, string][] = [
  ['U+202A', '‪'],
  ['U+202B', '‫'],
  ['U+202C', '‬'],
  ['U+202D', '‭'],
  ['U+202E', '‮'],
  ['U+2066', '⁦'],
  ['U+2067', '⁧'],
  ['U+2068', '⁨'],
  ['U+2069', '⁩'],
];

describe('H6: bidirectional control characters in agency names are a 400', () => {
  it.each(BIDI)('POST /api/agencies name with %s', async (_, ch) => {
    const res = await call(agenciesPost, '/api/agencies', {
      method: 'POST',
      cookie: h.cookieFor(team.owner.userId),
      body: { name: `Acme${ch}Corp` },
    });
    expect([res.status, errorOf(res).code]).toEqual([400, 'invalid_input']);
  });

  it.each(BIDI)('PATCH /api/agencies/:id name with %s', async (_, ch) => {
    const res = await call(agencyPatch, `/api/agencies/${team.agencyId}`, {
      method: 'PATCH',
      cookie: h.cookieFor(team.owner.userId),
      params: { agencyId: team.agencyId },
      body: { name: `Acme${ch}Corp` },
    });
    expect([res.status, errorOf(res).code]).toEqual([400, 'invalid_input']);
  });

  it('right-to-left letters and the plain marks U+200E/U+200F stay allowed', async () => {
    const res = await call(agenciesPost, '/api/agencies', {
      method: 'POST',
      cookie: h.cookieFor(team.owner.userId),
      body: { name: 'סוכנות ‏טורטה' },
    });
    expect(res.status).toBe(201);
  });
});
