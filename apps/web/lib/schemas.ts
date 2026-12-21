import {
  AGENCY_SLUG_MAX_LENGTH,
  AGENCY_SLUG_RE,
  EMAIL_INPUT_MAX_LENGTH,
  ROLES,
  hasNoBidiControls,
  isAgencyNameLengthOk,
  isCleanText,
} from '@texttorta/core';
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

/**
 * An agency name. Checked the way the database CHECK sees it: after the same normalisation (bidi controls
 * removed, white space trimmed), counted in characters (code points), 1..200. A UTF-16 length check would refuse
 * 101..200 emoji the database accepts and accept padding the database trims away. The raw length is bounded by
 * the 16 KiB body limit.
 */
export const agencyNameSchema = z
  .string()
  .refine(isCleanText, { message: 'contains a NUL character or a lone surrogate' })
  .refine(hasNoBidiControls, { message: 'contains a bidirectional control character' })
  .refine(isAgencyNameLengthOk, { message: 'must be 1 to 200 characters' });

export const roleSchema = z.enum(ROLES);

/** Every body schema is strict: an unknown key (`agencyId`, `userId`, `role` where none is expected) is refused. */
export const createAgencySchema = z
  .object({
    name: agencyNameSchema,
    slug: text(1, AGENCY_SLUG_MAX_LENGTH).regex(AGENCY_SLUG_RE).optional(),
  })
  .strict();

export const renameAgencySchema = z.object({ name: agencyNameSchema }).strict();
export const selectAgencySchema = z.object({ agencyId: text(36, 36).pipe(z.uuid()) }).strict();
export const changeRoleSchema = z.object({ role: roleSchema }).strict();
export const inviteSchema = z
  .object({ email: text(1, EMAIL_INPUT_MAX_LENGTH), role: roleSchema })
  .strict();
export const orderNumberSchema = z.object({ number: text(1, 20) }).strict();
export const replySchema = z.object({ body: text(1, 3200) }).strict();
export const assignSchema = z.object({ userId: text(36, 36).pipe(z.uuid()).nullable() }).strict();
export const suppressionSchema = z.object({ phone: text(1, 40) }).strict();
export const helpTextSchema = z.object({ helpText: text(1, 640) }).strict();
export const acceptInviteSchema = z.object({ token: text(1, 256) }).strict();
