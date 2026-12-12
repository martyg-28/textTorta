import { DomainError } from '@texttorta/core';
import { publicRoute } from '../../../lib/http';

export const dynamic = 'force-dynamic';

/**
 * Any /api path no other route owns: the standard JSON 404 (with Cache-Control: no-store like every /api
 * response) instead of Next.js's HTML not-found page.
 */
const notFound = publicRoute({ route: '/api/*' }, async () => {
  throw new DomainError('not_found');
});

export const GET = notFound;
export const POST = notFound;
export const PUT = notFound;
export const PATCH = notFound;
export const DELETE = notFound;
export const OPTIONS = notFound;
export const HEAD = notFound;
