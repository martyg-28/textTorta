import { GET as agencyGet, PATCH as agencyPatch } from '../app/api/agencies/[agencyId]/route';
import {
  GET as invitesGet,
  POST as invitesPost,
} from '../app/api/agencies/[agencyId]/invites/route';
import { DELETE as inviteDelete } from '../app/api/agencies/[agencyId]/invites/[inviteId]/route';
import { GET as membersGet } from '../app/api/agencies/[agencyId]/members/route';
import {
  DELETE as memberDelete,
  PATCH as memberPatch,
} from '../app/api/agencies/[agencyId]/members/[userId]/route';
import {
  GET as contactsGet,
  POST as contactsPost,
} from '../app/api/agencies/[agencyId]/contacts/route';
import { POST as contactsSearch } from '../app/api/agencies/[agencyId]/contacts/search/route';
import {
  DELETE as contactDelete,
  GET as contactGet,
  PATCH as contactPatch,
} from '../app/api/agencies/[agencyId]/contacts/[contactId]/route';
import { POST as agenciesPost } from '../app/api/agencies/route';
import { POST as acceptPost } from '../app/api/invites/accept/route';
import { GET as meGet } from '../app/api/me/route';
import { POST as sessionAgencyPost } from '../app/api/session/agency/route';
import { POST as logoutPost } from '../app/api/auth/logout/route';

export interface RouteCase {
  name: string;
  handler: unknown;
  method: string;
  path: string;
  params: Record<string, string>;
  body?: unknown;
  /** Needs an agency in the path. */
  agencyScoped: boolean;
}

/** Every authenticated route, with a plausible request for the given ids. */
export function authedRoutes(ids: {
  agencyId: string;
  userId: string;
  inviteId: string;
  /** Defaults to an id that exists nowhere. */
  contactId?: string;
}): RouteCase[] {
  const { agencyId, userId, inviteId } = ids;
  const contactId = ids.contactId ?? '00000000-0000-4000-8000-0000000000cc';
  const base = `/api/agencies/${agencyId}`;
  return [
    {
      name: 'GET /api/me',
      handler: meGet,
      method: 'GET',
      path: '/api/me',
      params: {},
      agencyScoped: false,
    },
    {
      name: 'POST /api/agencies',
      handler: agenciesPost,
      method: 'POST',
      path: '/api/agencies',
      params: {},
      body: { name: 'Should Not Exist' },
      agencyScoped: false,
    },
    {
      name: 'POST /api/session/agency',
      handler: sessionAgencyPost,
      method: 'POST',
      path: '/api/session/agency',
      params: {},
      body: { agencyId },
      agencyScoped: true,
    },
    {
      name: 'POST /api/invites/accept',
      handler: acceptPost,
      method: 'POST',
      path: '/api/invites/accept',
      params: {},
      body: { token: 'x'.repeat(43) },
      agencyScoped: false,
    },
    {
      name: 'GET /api/agencies/:agencyId',
      handler: agencyGet,
      method: 'GET',
      path: base,
      params: { agencyId },
      agencyScoped: true,
    },
    {
      name: 'PATCH /api/agencies/:agencyId',
      handler: agencyPatch,
      method: 'PATCH',
      path: base,
      params: { agencyId },
      body: { name: 'Renamed' },
      agencyScoped: true,
    },
    {
      name: 'GET members',
      handler: membersGet,
      method: 'GET',
      path: `${base}/members`,
      params: { agencyId },
      agencyScoped: true,
    },
    {
      name: 'PATCH member',
      handler: memberPatch,
      method: 'PATCH',
      path: `${base}/members/${userId}`,
      params: { agencyId, userId },
      body: { role: 'admin' },
      agencyScoped: true,
    },
    {
      name: 'DELETE member',
      handler: memberDelete,
      method: 'DELETE',
      path: `${base}/members/${userId}`,
      params: { agencyId, userId },
      agencyScoped: true,
    },
    {
      name: 'GET invites',
      handler: invitesGet,
      method: 'GET',
      path: `${base}/invites`,
      params: { agencyId },
      agencyScoped: true,
    },
    {
      name: 'POST invites',
      handler: invitesPost,
      method: 'POST',
      path: `${base}/invites`,
      params: { agencyId },
      body: { email: 'someone@example.com', role: 'agent' },
      agencyScoped: true,
    },
    {
      name: 'DELETE invite',
      handler: inviteDelete,
      method: 'DELETE',
      path: `${base}/invites/${inviteId}`,
      params: { agencyId, inviteId },
      agencyScoped: true,
    },
    {
      name: 'GET contacts',
      handler: contactsGet,
      method: 'GET',
      path: `${base}/contacts`,
      params: { agencyId },
      agencyScoped: true,
    },
    {
      name: 'POST contacts',
      handler: contactsPost,
      method: 'POST',
      path: `${base}/contacts`,
      params: { agencyId },
      body: { phone: '(415) 555-0142' },
      agencyScoped: true,
    },
    {
      name: 'POST contacts search',
      handler: contactsSearch,
      method: 'POST',
      path: `${base}/contacts/search`,
      params: { agencyId },
      body: { q: 'ab' },
      agencyScoped: true,
    },
    {
      name: 'GET contact',
      handler: contactGet,
      method: 'GET',
      path: `${base}/contacts/${contactId}`,
      params: { agencyId, contactId },
      agencyScoped: true,
    },
    {
      name: 'PATCH contact',
      handler: contactPatch,
      method: 'PATCH',
      path: `${base}/contacts/${contactId}`,
      params: { agencyId, contactId },
      body: { company: 'Renamed Co' },
      agencyScoped: true,
    },
    {
      name: 'DELETE contact',
      handler: contactDelete,
      method: 'DELETE',
      path: `${base}/contacts/${contactId}`,
      params: { agencyId, contactId },
      agencyScoped: true,
    },
    {
      name: 'POST /api/auth/logout',
      handler: logoutPost,
      method: 'POST',
      path: '/api/auth/logout',
      params: {},
      agencyScoped: false,
    },
  ];
}
