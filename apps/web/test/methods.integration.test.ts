import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeAgency } from '../../../packages/core/test/helpers';
import { useRefusalLogDestination } from '../lib/methods';
import { call, errorOf, startHarness, type ApiHarness } from './harness';
import * as agencies from '../app/api/agencies/route';
import * as agency from '../app/api/agencies/[agencyId]/route';
import * as members from '../app/api/agencies/[agencyId]/members/route';
import * as member from '../app/api/agencies/[agencyId]/members/[userId]/route';
import * as invites from '../app/api/agencies/[agencyId]/invites/route';
import * as invite from '../app/api/agencies/[agencyId]/invites/[inviteId]/route';
import * as logout from '../app/api/auth/logout/route';
import * as callback from '../app/api/auth/callback/route';
import * as login from '../app/api/auth/login/route';
import * as me from '../app/api/me/route';
import * as ready from '../app/api/ready/route';
import * as health from '../app/api/health/route';
import * as sessionAgency from '../app/api/session/agency/route';
import * as accept from '../app/api/invites/accept/route';
import * as numbers from '../app/api/agencies/[agencyId]/numbers/route';
import * as numbersAvailable from '../app/api/agencies/[agencyId]/numbers/available/route';
import * as conversations from '../app/api/agencies/[agencyId]/conversations/route';
import * as conversationMessages from '../app/api/agencies/[agencyId]/conversations/[conversationId]/messages/route';
import * as assignment from '../app/api/agencies/[agencyId]/conversations/[conversationId]/assignment/route';
import * as conversationRead from '../app/api/agencies/[agencyId]/conversations/[conversationId]/read/route';
import * as suppressions from '../app/api/agencies/[agencyId]/suppressions/route';
import * as usage from '../app/api/agencies/[agencyId]/usage/route';
import * as messaging from '../app/api/agencies/[agencyId]/messaging/route';
import * as inboxEvents from '../app/api/agencies/[agencyId]/inbox/events/route';
import * as telnyxWebhook from '../app/api/webhooks/telnyx/route';
import * as contactsRoute from '../app/api/agencies/[agencyId]/contacts/route';
import * as contactsSearch from '../app/api/agencies/[agencyId]/contacts/search/route';
import * as contactRoute from '../app/api/agencies/[agencyId]/contacts/[contactId]/route';

const ID = '00000000-0000-4000-8000-000000000001';

interface RouteCase {
  module: Record<string, unknown>;
  path: string;
  route: string;
  supported: string[];
}

const ROUTES: RouteCase[] = [
  { module: agencies, path: '/api/agencies', route: '/api/agencies', supported: ['POST'] },
  {
    module: agency,
    path: `/api/agencies/${ID}`,
    route: '/api/agencies/:agencyId',
    supported: ['GET', 'PATCH'],
  },
  {
    module: members,
    path: `/api/agencies/${ID}/members`,
    route: '/api/agencies/:agencyId/members',
    supported: ['GET'],
  },
  {
    module: member,
    path: `/api/agencies/${ID}/members/${ID}`,
    route: '/api/agencies/:agencyId/members/:userId',
    supported: ['PATCH', 'DELETE'],
  },
  {
    module: invites,
    path: `/api/agencies/${ID}/invites`,
    route: '/api/agencies/:agencyId/invites',
    supported: ['GET', 'POST'],
  },
  {
    module: invite,
    path: `/api/agencies/${ID}/invites/${ID}`,
    route: '/api/agencies/:agencyId/invites/:inviteId',
    supported: ['DELETE'],
  },
  {
    module: contactsRoute,
    path: `/api/agencies/${ID}/contacts`,
    route: '/api/agencies/:agencyId/contacts',
    supported: ['GET', 'POST'],
  },
  {
    module: contactsSearch,
    path: `/api/agencies/${ID}/contacts/search`,
    route: '/api/agencies/:agencyId/contacts/search',
    supported: ['POST'],
  },
  {
    module: contactRoute,
    path: `/api/agencies/${ID}/contacts/${ID}`,
    route: '/api/agencies/:agencyId/contacts/:contactId',
    supported: ['GET', 'PATCH', 'DELETE'],
  },
  { module: logout, path: '/api/auth/logout', route: '/api/auth/logout', supported: ['POST'] },
  { module: callback, path: '/api/auth/callback', route: '/api/auth/callback', supported: ['GET'] },
  { module: login, path: '/api/auth/login', route: '/api/auth/login', supported: ['GET'] },
  { module: me, path: '/api/me', route: '/api/me', supported: ['GET'] },
  { module: ready, path: '/api/ready', route: '/api/ready', supported: ['GET'] },
  { module: health, path: '/api/health', route: '/api/health', supported: ['GET'] },
  {
    module: sessionAgency,
    path: '/api/session/agency',
    route: '/api/session/agency',
    supported: ['POST'],
  },
  {
    module: accept,
    path: '/api/invites/accept',
    route: '/api/invites/accept',
    supported: ['POST'],
  },
  {
    module: numbers,
    path: `/api/agencies/${ID}/numbers`,
    route: '/api/agencies/:agencyId/numbers',
    supported: ['GET', 'POST'],
  },
  {
    module: numbersAvailable,
    path: `/api/agencies/${ID}/numbers/available`,
    route: '/api/agencies/:agencyId/numbers/available',
    supported: ['GET'],
  },
  {
    module: conversations,
    path: `/api/agencies/${ID}/conversations`,
    route: '/api/agencies/:agencyId/conversations',
    supported: ['GET'],
  },
  {
    module: conversationMessages,
    path: `/api/agencies/${ID}/conversations/${ID}/messages`,
    route: '/api/agencies/:agencyId/conversations/:conversationId/messages',
    supported: ['GET', 'POST'],
  },
  {
    module: assignment,
    path: `/api/agencies/${ID}/conversations/${ID}/assignment`,
    route: '/api/agencies/:agencyId/conversations/:conversationId/assignment',
    supported: ['PATCH'],
  },
  {
    module: conversationRead,
    path: `/api/agencies/${ID}/conversations/${ID}/read`,
    route: '/api/agencies/:agencyId/conversations/:conversationId/read',
    supported: ['POST'],
  },
  {
    module: suppressions,
    path: `/api/agencies/${ID}/suppressions`,
    route: '/api/agencies/:agencyId/suppressions',
    supported: ['GET', 'POST', 'DELETE'],
  },
  {
    module: usage,
    path: `/api/agencies/${ID}/usage`,
    route: '/api/agencies/:agencyId/usage',
    supported: ['GET'],
  },
  {
    module: messaging,
    path: `/api/agencies/${ID}/messaging`,
    route: '/api/agencies/:agencyId/messaging',
    supported: ['GET', 'PATCH'],
  },
  {
    module: inboxEvents,
    path: `/api/agencies/${ID}/inbox/events`,
    route: '/api/agencies/:agencyId/inbox/events',
    supported: ['GET'],
  },
  {
    module: telnyxWebhook,
    path: '/api/webhooks/telnyx',
    route: '/api/webhooks/telnyx',
    supported: ['POST'],
  },
];

/** Route the 405 log lines to memory for the rest of the test. */
function captureRefusals(): { lines: () => Record<string, unknown>[] } {
  const chunks: string[] = [];
  useRefusalLogDestination(
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        chunks.push(chunk.toString());
        done();
      },
    }),
  );
  return {
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

let h: ApiHarness;

beforeAll(async () => {
  h = await startHarness();
});

afterAll(async () => {
  await h.close();
});

describe('P1-11: a wrong method on an API route is a JSON 405', () => {
  it('covers every route file under app/api (so a new route cannot forget it)', () => {
    const root = path.resolve(import.meta.dirname, '../app/api');
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const full = path.join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (entry === 'route.ts') found.push(full);
      }
    };
    walk(root);
    const catchAll = path.join(root, '[...path]', 'route.ts');
    const withHelper = found.filter(
      (f) => f !== catchAll && readFileSync(f, 'utf8').includes('unsupportedMethods('),
    );
    expect(withHelper.length).toBe(found.length - 1);
    expect(ROUTES.length).toBe(found.length - 1);
  });

  for (const r of ROUTES) {
    it(`${r.route}: exports a handler for every method and OPTIONS`, () => {
      for (const method of [...METHODS, 'OPTIONS']) {
        expect(typeof r.module[method], `${r.route} ${method}`).toBe('function');
      }
    });

    for (const method of METHODS.filter((m) => !r.supported.includes(m))) {
      it(`${method} ${r.route} is 405 method_not_allowed with Allow, a request id and a log line`, async () => {
        const out = captureRefusals();
        let res: Awaited<ReturnType<typeof call>>;
        let lines: Record<string, unknown>[];
        try {
          res = await call(r.module[method], r.path, {
            method,
            params: { agencyId: ID, userId: ID, inviteId: ID },
          });
          lines = out.lines();
        } finally {
          useRefusalLogDestination(undefined);
        }
        expect(res.status).toBe(405);
        expect(errorOf(res).code).toBe('method_not_allowed');
        expect(res.headers.get('content-type')).toMatch(/application\/json/);
        const allow = (res.headers.get('allow') ?? '').split(', ');
        expect(allow).toEqual(
          [
            ...new Set([
              ...r.supported,
              ...(r.supported.includes('GET') ? ['HEAD'] : []),
              'OPTIONS',
            ]),
          ].sort(),
        );
        expect(res.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
        expect(res.headers.get('cache-control')).toBe('no-store');
        const line = lines.find((l) => l.status === 405);
        expect(line).toMatchObject({
          route: r.route,
          method,
          status: 405,
          request_id: res.headers.get('x-request-id'),
        });
      });
    }

    it(`OPTIONS ${r.route} is 204 with the same Allow header`, async () => {
      const res = await call(r.module.OPTIONS, r.path, { method: 'OPTIONS' });
      expect(res.status).toBe(204);
      expect(res.headers.get('allow')).toContain('OPTIONS');
      for (const m of r.supported) expect(res.headers.get('allow')).toContain(m);
    });
  }

  it('the supported methods still work: GET /api/health 200, POST /api/me is 405 without needing a session or origin', async () => {
    const x = await makeAgency(h.db, 'methods');
    const ok = await call(me.GET, '/api/me', { cookie: h.cookieFor(x.owner.userId) });
    expect(ok.status).toBe(200);
    captureRefusals();
    const wrong = await call(me.POST, '/api/me', {
      method: 'POST',
      origin: 'https://evil.example',
    });
    useRefusalLogDestination(undefined);
    expect(wrong.status).toBe(405);
  });
});

describe('N9: 405 lines go through the structured logger', () => {
  const refuse = async (): Promise<void> => {
    await call(me.POST, '/api/me', { method: 'POST' });
  };

  afterAll(() => {
    useRefusalLogDestination(undefined);
    delete process.env.LOG_LEVEL;
  });

  it('has the same shape as other lines (level label, ts, msg, request id) and not the console', async () => {
    delete process.env.LOG_LEVEL;
    const out = captureRefusals();
    await refuse();
    const [line] = out.lines();
    expect(line).toMatchObject({
      level: 'warn',
      msg: 'request refused',
      route: '/api/me',
      method: 'POST',
      status: 405,
      error_code: 'method_not_allowed',
    });
    expect(line?.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(line?.request_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('honours LOG_LEVEL: silent at error, written at warn and debug', async () => {
    for (const [level, expected] of [
      ['error', 0],
      ['fatal', 0],
      ['warn', 1],
      ['debug', 1],
      ['nonsense', 1],
    ] as const) {
      process.env.LOG_LEVEL = level;
      const out = captureRefusals();
      await refuse();
      expect(out.lines(), level).toHaveLength(expected);
    }
  });

  it('does not import the application or the database layer', async () => {
    const source = readFileSync(path.resolve(import.meta.dirname, '../lib/methods.ts'), 'utf8');
    const imports = [...source.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
    expect(imports.sort()).toEqual(['@texttorta/core/logger', 'node:crypto', 'pino']);
  });
});
