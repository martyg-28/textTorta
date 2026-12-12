import { ROLES } from '@texttorta/core';
import { z } from 'zod';

export const roleSchema = z.enum(ROLES);

/** Every body schema is strict: an unknown key (`agencyId`, `userId`, `role` where none is expected) is refused. */
export const createAgencySchema = z
  .object({
    name: z.string().min(1).max(400),
    slug: z
      .string()
      .regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/)
      .optional(),
  })
  .strict();

export const renameAgencySchema = z.object({ name: z.string().min(1).max(400) }).strict();
export const selectAgencySchema = z.object({ agencyId: z.uuid() }).strict();
export const changeRoleSchema = z.object({ role: roleSchema }).strict();
export const inviteSchema = z
  .object({ email: z.string().min(1).max(320), role: roleSchema })
  .strict();
export const acceptInviteSchema = z.object({ token: z.string().min(1).max(256) }).strict();
