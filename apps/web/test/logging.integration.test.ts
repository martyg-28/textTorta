import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeTeam, makeUser } from '../../../packages/core/test/helpers';
import { call, startHarness, type ApiHarness } from './harness';
import { POST as invitesPost } from '../app/api/agencies/[agencyId]/invites/route';
import { GET as membersGet } from '../app/api/agencies/[agencyId]/members/route';
import { POST as contactsPost } from '../app/api/agencies/[agencyId]/contacts/route';
import { POST as contactsSearch } from '../app/api/agencies/[agencyId]/contacts/search/route';
import { GET as meGet } from '../app/api/me/route';
import { POST as acceptPost } from '../app/api/invites/accept/route';

let h: ApiHarness;

beforeAll(async () => {
  h = await startHarness();
});

afterAll(async () => {
  await h.close();
});

describe('structured request logging', () => {
  it('logs one JSON line per request with request_id, agency_id and user_id, and the route template', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'log');
    h.logs.length = 0;
    const res = await call(membersGet, `/api/agencies/${x.agencyId}/members`, {
      cookie: h.cookieFor(x.owner.userId),
      params: { agencyId: x.agencyId },
    });
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toMatchObject({
      level: 'info',
      msg: 'request',
      request_id: res.headers.get('x-request-id'),
      agency_id: x.agencyId,
      user_id: x.owner.userId,
      method: 'GET',
      route: '/api/agencies/:agencyId/members',
      status: 200,
    });
    expect(typeof h.logs[0]?.duration_ms).toBe('number');
    expect(typeof h.logs[0]?.ts).toBe('string');
  });

  it('logs refusals without a user for 401 and with one for 403', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'log-refused');
    const outsider = await makeUser(h.db, 'log-outsider');
    h.logs.length = 0;
    await call(meGet, '/api/me', {});
    await call(membersGet, `/api/agencies/${x.agencyId}/members`, {
      cookie: h.cookieFor(outsider.userId),
      params: { agencyId: x.agencyId },
    });
    expect(h.logs.map((l) => [l.level, l.status])).toEqual([
      ['warn', 401],
      ['warn', 403],
    ]);
    expect(h.logs[0]).not.toHaveProperty('user_id');
    expect(h.logs[1]).toMatchObject({
      user_id: outsider.userId,
      agency_id: x.agencyId,
      error_code: 'forbidden',
    });
  });

  it('never logs cookies, tokens, request bodies, full email addresses or the real path', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'log-secret');
    const invitee = await makeUser(h.db, 'log-invitee', true);
    h.logs.length = 0;
    const cookie = h.cookieFor(x.owner.userId);
    const created = await call(invitesPost, `/api/agencies/${x.agencyId}/invites`, {
      method: 'POST',
      cookie,
      params: { agencyId: x.agencyId },
      body: { email: invitee.email, role: 'agent' },
      headers: { Authorization: 'Bearer super-secret-bearer-value' },
    });
    const token = (created.json as { inviteUrl: string }).inviteUrl.split('/invite/')[1] as string;
    await call(acceptPost, '/api/invites/accept', {
      method: 'POST',
      cookie: h.cookieFor(invitee.userId),
      body: { token },
    });
    await call(acceptPost, '/api/invites/accept', {
      method: 'POST',
      cookie: h.cookieFor(invitee.userId),
      body: { token: 'forged-token-value-1234567890' },
    });
    const text = JSON.stringify(h.logs);
    expect(h.logs.length).toBeGreaterThanOrEqual(3);
    for (const secret of [
      cookie.split('=')[1] as string,
      'tt_session',
      token,
      'forged-token-value',
      'super-secret-bearer-value',
      invitee.email,
      x.owner.email,
      '/invite/',
    ]) {
      expect(text, secret).not.toContain(secret);
    }
    expect(text).not.toMatch(/@/);
    for (const line of h.logs) {
      expect(Object.keys(line).sort()).toEqual(
        expect.arrayContaining(['level', 'msg', 'request_id', 'route', 'status', 'ts']),
      );
    }
  });

  it('never logs a contact phone number, email address or name, on success or on failure', async () => {
    const x = await makeTeam(h.db, h.t.ownerUrl, 'log-contact');
    h.logs.length = 0;
    const cookie = h.cookieFor(x.owner.userId);
    const params = { agencyId: x.agencyId };
    const body = {
      phone: '(415) 555-0177',
      firstName: 'Zebulon',
      lastName: 'Quillfeather',
      email: 'zebulon.q@contact-log.example',
      company: 'Quillfeather Holdings',
    };
    const path = `/api/agencies/${x.agencyId}/contacts`;
    const ok = await call(contactsPost, path, { method: 'POST', cookie, params, body });
    const dup = await call(contactsPost, path, { method: 'POST', cookie, params, body });
    const bad = await call(contactsPost, path, {
      method: 'POST',
      cookie,
      params,
      body: { ...body, phone: '415-555-01' },
    });
    const found = await call(contactsSearch, `${path}/search`, {
      method: 'POST',
      cookie,
      params,
      body: { q: 'quillf' },
    });
    const phoneSearch = await call(contactsSearch, `${path}/search`, {
      method: 'POST',
      cookie,
      params,
      body: { q: '415-555-0177' },
    });
    expect([ok.status, dup.status, bad.status, found.status, phoneSearch.status]).toEqual([
      201, 409, 400, 200, 200,
    ]);
    const text = JSON.stringify(h.logs);
    for (const secret of [
      '4155550177',
      '555-0177',
      'Zebulon',
      'Quillfeather',
      'zebulon.q',
      'contact-log.example',
      'quillf',
    ]) {
      expect(text, secret).not.toContain(secret);
    }
    expect(h.logs.map((l) => l.status)).toEqual([201, 409, 400, 200, 200]);
    expect(h.logs[1]).toMatchObject({ error_code: 'contact_exists', level: 'warn' });
  });
});
