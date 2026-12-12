import { randomBytes } from 'node:crypto';

/** A URL-safe, unique agency slug derived from the name: `acme-torta-3fa91c07`. Always matches the database CHECK. */
export function generateSlug(name: string): string {
  const base = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return `${base === '' ? 'agency' : base}-${randomBytes(4).toString('hex')}`;
}
