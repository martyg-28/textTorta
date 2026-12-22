import {
  DomainError,
  TELNYX_SIGNATURE_HEADER,
  TELNYX_TIMESTAMP_HEADER,
  ingestEvent,
  parseTelnyxEvent,
  verifyTelnyxSignature,
} from '@texttorta/core';
import {
  bodyLimitFor,
  declaresOversizeBody,
  isSwallowedChunkedBody,
} from '../../../../lib/body-limit';
import { HttpError, messagingNotConfigured } from '../../../../lib/errors';
import { json, publicRoute, readCapped, unsupportedMethods } from '../../../../lib/http';

export const dynamic = 'force-dynamic';

const tooLarge = (): HttpError =>
  new HttpError({ status: 413, code: 'payload_too_large', message: 'The request is too large.' });

/**
 * Provider events. No session and no origin check: the Ed25519 signature over the raw bytes is the
 * authentication. The body is never logged.
 */
export const POST = publicRoute(
  { route: '/api/webhooks/telnyx', skipOriginCheck: true },
  async ({ app, request, log, requestId }) => {
    const limit = bodyLimitFor('/api/webhooks/telnyx');
    if (declaresOversizeBody(request.headers.get('content-length'), limit)) throw tooLarge();
    const rawBody = await readCapped(request, limit, tooLarge);
    if (isSwallowedChunkedBody(request.headers.get('transfer-encoding'), rawBody.toString())) {
      throw tooLarge();
    }
    const { webhookKey, provider, liveSendingEnabled } = app.messaging;
    if (webhookKey === null || provider === null) throw messagingNotConfigured();
    const verdict = verifyTelnyxSignature({
      publicKey: webhookKey,
      signature: request.headers.get(TELNYX_SIGNATURE_HEADER),
      timestamp: request.headers.get(TELNYX_TIMESTAMP_HEADER),
      rawBody,
      nowMs: Date.now(),
    });
    if (verdict !== 'ok') {
      throw new HttpError({
        status: 401,
        code: 'invalid_signature',
        message: 'The webhook signature is not valid.',
      });
    }
    const event = parseTelnyxEvent(rawBody);
    if (event === null) throw new DomainError('invalid_input');
    const outcome = await ingestEvent(app.db, event, {
      providerName: provider.name,
      liveSendingEnabled,
    });
    if (outcome === 'retry') {
      // The report overtook the send that it reports on: ask for it again.
      throw new HttpError({
        status: 503,
        code: 'service_unavailable',
        message: 'Try again.',
        retryAfter: 5,
      });
    }
    if (outcome === 'unmatched' && event.kind === 'status') {
      log.warn(
        { request_id: requestId, provider_message_id: event.providerMessageId },
        'delivery report matched no message and was ignored',
      );
      return json({ received: true, outcome: 'ignored' });
    }
    return json({ received: true, outcome });
  },
);

export const { GET, PUT, PATCH, DELETE, HEAD, OPTIONS } = unsupportedMethods(
  '/api/webhooks/telnyx',
  ['POST'],
);
