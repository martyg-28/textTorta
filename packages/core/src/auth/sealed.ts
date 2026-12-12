import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Authenticated encryption (AES-256-GCM) of a small JSON object, for cookies. The key is derived from the
 * secret with HKDF for one `purpose`, and the purpose is also bound in as additional authenticated data, so a
 * value sealed for one purpose (the session) can never be opened as another (the sign-in flow). Any change
 * to the value, a different secret or a different purpose makes `open` return null.
 *
 * Format: `v1.<iv>.<ciphertext>.<tag>`, each part base64url.
 */
const VERSION = 'v1';

function keyFor(secret: string, purpose: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, 'texttorta/sealed-cookie', purpose, 32));
}

export function seal(
  payload: Readonly<Record<string, unknown>>,
  secret: string,
  purpose: string,
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFor(secret, purpose), iv);
  cipher.setAAD(Buffer.from(purpose, 'utf8'));
  const body = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    VERSION,
    iv.toString('base64url'),
    body.toString('base64url'),
    tag.toString('base64url'),
  ].join('.');
}

/**
 * The sealed object, or null for anything that is not exactly a value sealed with this secret and purpose.
 * `secret` may be a list (the current secret and the previous one, during a rotation): the value opens if any
 * of them opens it.
 */
export function open(
  value: string,
  secret: string | readonly string[],
  purpose: string,
): Record<string, unknown> | null {
  if (typeof secret !== 'string') {
    for (const candidate of secret) {
      const opened = open(value, candidate, purpose);
      if (opened !== null) return opened;
    }
    return null;
  }
  if (value.length > 4096) return null;
  const parts = value.split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) return null;
  try {
    const iv = Buffer.from(parts[1] as string, 'base64url');
    const body = Buffer.from(parts[2] as string, 'base64url');
    const tag = Buffer.from(parts[3] as string, 'base64url');
    if (iv.length !== 12 || tag.length !== 16) return null;
    // Canonical encoding only: spare bits in the last base64url character must not be a way to make a
    // different string that opens as the same value.
    if (
      iv.toString('base64url') !== parts[1] ||
      body.toString('base64url') !== parts[2] ||
      tag.toString('base64url') !== parts[3]
    ) {
      return null;
    }
    const decipher = createDecipheriv('aes-256-gcm', keyFor(secret, purpose), iv);
    decipher.setAAD(Buffer.from(purpose, 'utf8'));
    decipher.setAuthTag(tag);
    const text = Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
