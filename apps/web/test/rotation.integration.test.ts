import { randomBytes } from 'node:crypto';
import { SESSION_COOKIE, createSession } from '@texttorta/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeTeam, type Team } from '../../../packages/core/test/helpers';
import { GET as meGet } from '../app/api/me/route';
import { call, startHarness, type ApiHarness } from './harness';

const previous = randomBytes(32).toString('base64url');
let h: ApiHarness;
let team: Team;

beforeAll(async () => {
  h = await startHarness({ previousSecret: previous });
  team = await makeTeam(h.db, h.t.ownerUrl, 'rotation');
});

afterAll(async () => {
  await h.close();
});

const me = (cookie: string) => call(meGet, '/api/me', { cookie });
const sealedWith = (secret: string) =>
  `${SESSION_COOKIE}=${createSession(secret, team.owner.userId)}`;

describe('G11: SESSION_SECRET rotation', () => {
  it('a session sealed with SESSION_SECRET_PREVIOUS is accepted', async () => {
    expect((await me(sealedWith(previous))).status).toBe(200);
  });

  it('a session sealed with the current secret is accepted', async () => {
    expect((await me(h.cookieFor(team.owner.userId))).status).toBe(200);
  });

  it('a session sealed with a secret that is neither is a 401', async () => {
    expect((await me(sealedWith(randomBytes(32).toString('base64url')))).status).toBe(401);
  });
});
