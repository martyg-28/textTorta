import { isDomainError, registerAgency } from '@texttorta/core';
import { agencyCookie } from '../../../lib/auth';
import { authedRoute, json, readJson, unsupportedMethods } from '../../../lib/http';
import { createAgencySchema } from '../../../lib/schemas';
import { generateSlug } from '../../../lib/slug';

export const dynamic = 'force-dynamic';

/** A second create-agency with the same name inside this window, without a chosen address, is a double submit. */
const DOUBLE_SUBMIT_WINDOW_SECONDS = 10;

/** Create an agency; the caller becomes its first owner and it becomes their selected agency. */
export const POST = authedRoute(
  { route: '/api/agencies' },
  async ({ app, user, request, bindAgency }) => {
    const body = await readJson(request, createAgencySchema);
    let agencyId: string | undefined;
    for (let attempt = 0; agencyId === undefined; attempt++) {
      try {
        agencyId = await registerAgency(app.db, {
          userId: user.userId,
          name: body.name,
          slug: body.slug ?? generateSlug(body.name),
          // No chosen address: a repeat of the same name within a few seconds is a double submit, not a second agency.
          ...(body.slug === undefined ? { dedupeSeconds: DOUBLE_SUBMIT_WINDOW_SECONDS } : {}),
        });
      } catch (error) {
        // A generated slug can collide (rarely); a slug the caller chose cannot be silently changed.
        const retry =
          body.slug === undefined &&
          attempt < 3 &&
          isDomainError(error) &&
          error.code === 'slug_taken';
        if (!retry) throw error;
      }
    }
    bindAgency(agencyId);
    return json({ agencyId }, { status: 201, cookies: [agencyCookie(app, agencyId)] });
  },
);

// Every other method: a JSON 405 with Allow, a request id and a log line (see unsupportedMethods).
export const { GET, PUT, PATCH, DELETE, HEAD, OPTIONS } = unsupportedMethods('/api/agencies', [
  'POST',
]);
