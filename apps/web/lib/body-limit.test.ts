import { describe, expect, it } from 'vitest';
import {
  BODY_LIMITS,
  DEFAULT_BODY_LIMIT_BYTES,
  bodyLimitFor,
  declaresOversizeBody,
} from './body-limit';

describe('bodyLimitFor', () => {
  it('gives every JSON API route the 16 KiB default, with the shipped map', () => {
    expect(DEFAULT_BODY_LIMIT_BYTES).toBe(16 * 1024);
    for (const path of [
      '/api/agencies',
      '/api/agencies/abc/invites',
      '/api/invites/accept',
      '/api/auth/logout',
      '/api',
      '/team',
      '/',
    ]) {
      expect(bodyLimitFor(path), path).toBe(16 * 1024);
    }
    expect(BODY_LIMITS['/api']).toBe(16 * 1024);
  });

  it('takes the longest matching prefix on a segment boundary', () => {
    const limits = { '/api': 100, '/api/uploads': 5_000, '/api/uploads/avatars': 200 };
    expect(bodyLimitFor('/api/agencies', limits)).toBe(100);
    expect(bodyLimitFor('/api/uploads', limits)).toBe(5_000);
    expect(bodyLimitFor('/api/uploads/x/y', limits)).toBe(5_000);
    expect(bodyLimitFor('/api/uploads/avatars', limits)).toBe(200);
    expect(bodyLimitFor('/api/uploads/avatars/me', limits)).toBe(200);
    // Not a segment boundary: /api/uploadsX is not under /api/uploads.
    expect(bodyLimitFor('/api/uploadsX', limits)).toBe(100);
    expect(bodyLimitFor('/api/uploads/', limits)).toBe(5_000);
  });

  it('falls back to the default when nothing matches, and ignores a trailing slash on a prefix', () => {
    expect(bodyLimitFor('/webhooks/x', { '/api': 1 })).toBe(DEFAULT_BODY_LIMIT_BYTES);
    expect(bodyLimitFor('/api/x', { '/api/': 7 })).toBe(7);
    expect(bodyLimitFor('/anything', {})).toBe(DEFAULT_BODY_LIMIT_BYTES);
    expect(bodyLimitFor('/anything', { '/': 9 })).toBe(9);
  });

  it('feeds declaresOversizeBody', () => {
    const limit = bodyLimitFor('/api/x', { '/api': 10 });
    expect(declaresOversizeBody('11', limit)).toBe(true);
    expect(declaresOversizeBody('10', limit)).toBe(false);
  });
});
