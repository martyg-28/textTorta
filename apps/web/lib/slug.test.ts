import { describe, expect, it } from 'vitest';
import { generateSlug } from './slug';

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

describe('generateSlug', () => {
  it.each([
    'Acme Torta',
    'Ünïcode Agency',
    '日本語',
    '   ',
    '---',
    "O'Brien & Sons, Ltd.",
    'x'.repeat(300),
    '​',
  ])('makes a valid slug for %j', (name) => {
    const slug = generateSlug(name);
    expect(slug).toMatch(SLUG_RE);
    expect(slug.length).toBeLessThanOrEqual(64);
  });

  it('is derived from the name and unique per call', () => {
    expect(generateSlug('Acme Torta')).toMatch(/^acme-torta-[0-9a-f]{8}$/);
    expect(generateSlug('Acme Torta')).not.toBe(generateSlug('Acme Torta'));
  });
});
