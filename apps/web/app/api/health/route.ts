import { unsupportedMethods } from '../../../lib/methods';
export const dynamic = 'force-dynamic';

export function GET(): Response {
  return Response.json({ status: 'ok' }, { headers: { 'Cache-Control': 'no-store' } });
}

// Every other method: a JSON 405 with Allow, a request id and a log line (see unsupportedMethods).
export const { POST, PUT, PATCH, DELETE, OPTIONS } = unsupportedMethods('/api/health', ['GET']);
