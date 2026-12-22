import { inboxRevision } from '@texttorta/core';
import { isDraining } from '../../../../../../lib/app';
import { authenticate } from '../../../../../../lib/auth';
import { agencyIdParam, authedRoute, unsupportedMethods } from '../../../../../../lib/http';

export const dynamic = 'force-dynamic';

interface Params {
  agencyId: string;
}

const POLL_MS = 1_500;
const HEARTBEAT_MS = 20_000;
/** The browser reconnects by itself; a stream is never older than this. */
const MAX_STREAM_MS = 5 * 60_000;

/**
 * Server-Sent Events for the live inbox. Events carry no content, only that something changed: the client then
 * reads through the ordinary routes. The session and membership are checked again on every poll, so signing
 * out or being removed ends the stream.
 */
export const GET = authedRoute<Params>(
  { route: '/api/agencies/:agencyId/inbox/events' },
  async ({ app, user, params, request, bindAgency }) => {
    const agencyId = agencyIdParam(params.agencyId);
    bindAgency(agencyId);
    const actor = { userId: user.userId, agencyId };
    const cookie = request.headers.get('cookie');
    let revision = await inboxRevision(app.db, actor);
    const encoder = new TextEncoder();
    const startedAt = Date.now();
    let lastWrite = startedAt;
    let timer: NodeJS.Timeout | undefined;
    let closed = false;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const write = (chunk: string): void => {
          lastWrite = Date.now();
          controller.enqueue(encoder.encode(chunk));
        };
        const end = (): void => {
          if (closed) return;
          closed = true;
          clearTimeout(timer);
          controller.close();
        };
        const poll = async (): Promise<void> => {
          if (request.signal.aborted || isDraining() || Date.now() - startedAt > MAX_STREAM_MS) {
            return end();
          }
          if ((await authenticate(app, cookie)) === null) return end();
          const next = await inboxRevision(app.db, actor);
          if (closed) return;
          if (next !== revision) {
            revision = next;
            write(`event: change\ndata: ${JSON.stringify({ revision })}\n\n`);
          } else if (Date.now() - lastWrite >= HEARTBEAT_MS) {
            write(': keep-alive\n\n');
          }
          schedule();
        };
        const schedule = (): void => {
          // Removed from the agency, database gone: end the stream and let the client's reconnect find out.
          timer = setTimeout(() => void poll().catch(end), POLL_MS);
        };
        // `ready` makes the client reload once, so nothing is lost between its first read and this stream.
        write(`retry: 2000\nevent: ready\ndata: ${JSON.stringify({ revision })}\n\n`);
        schedule();
      },
      cancel() {
        closed = true;
        clearTimeout(timer);
      },
    });
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
      },
    });
  },
);

export const { POST, PUT, PATCH, DELETE, OPTIONS } = unsupportedMethods(
  '/api/agencies/:agencyId/inbox/events',
  ['GET'],
);
