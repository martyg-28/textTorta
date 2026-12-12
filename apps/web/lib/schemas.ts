import { ROLES, hasNoBidiControls, isCleanText } from '@texttorta/core';
import { z } from 'zod';

/**
 * The one string schema every request field is built from: bounded, no NUL character and well-formed UTF-16
 * (no lone surrogate). PostgreSQL cannot store either, so without this they surfaced as HTTP 500. It also
 * refuses Unicode bidirectional control characters (U+202A to U+202E, U+2066 to U+2069), which can reorder
 * the text around them when a name is displayed; the database name normaliser strips them as a backstop.
 */
export const text = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max)
    .refine(isCleanText, { message: 'contains a NUL character or a lone surrogate' })
    .refine(hasNoBidiControls, { message: 'contains a bidirectional control character' });

export const roleSchema = z.enum(ROLES);

/** Every body schema is strict: an unknown key (`agencyId`, `userId`, `role` where none is expected) is refused. */
export const createAgencySchema = z
  .object({
    name: text(1, 400),
    slug: text(1, 64)
      .regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/)
      .optional(),
  })
  .strict();

export const renameAgencySchema = z.object({ name: text(1, 400) }).strict();
export const selectAgencySchema = z.object({ agencyId: text(36, 36).pipe(z.uuid()) }).strict();
export const changeRoleSchema = z.object({ role: roleSchema }).strict();
export const inviteSchema = z.object({ email: text(1, 320), role: roleSchema }).strict();
export const acceptInviteSchema = z.object({ token: text(1, 256) }).strict();
