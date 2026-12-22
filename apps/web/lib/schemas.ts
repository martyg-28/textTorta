import {
  AGENCY_SLUG_MAX_LENGTH,
  AGENCY_SLUG_RE,
  DomainError,
  EMAIL_INPUT_MAX_LENGTH,
  MAX_QUERY_LENGTH,
  ROLES,
  hasNoBidiControls,
  hasNoHiddenCharacters,
  isAgencyNameLengthOk,
  isCleanText,
} from '@texttorta/core';
import { z } from 'zod';
import { HttpError } from './errors';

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
 * A string of a contact request: `text`, and no C0 or C1 control character (contact fields are single-line,
 * so also no tab or line break), zero-width character or Unicode noncharacter (hasNoHiddenCharacters); the
 * contact database normalisers refuse the same set.
 */
const contactLine = (min: number, max: number) =>
  text(min, max).refine(hasNoHiddenCharacters, {
    message: 'contains a control, zero-width or noncharacter code point',
  });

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

/** An optional contact text field: a string, or null to clear it. Length limits mirror the database. */
const contactText = (max: number) => contactLine(0, max).nullable();

const contactFields = {
  firstName: contactText(100),
  lastName: contactText(100),
  email: contactText(320),
  company: contactText(200),
  region: contactText(2),
};

export const createContactSchema = z
  .object({ phone: contactLine(1, 64), ...partialOf(contactFields) })
  .strict();

/** A change names at least one field; absent keys are left alone and null clears an optional field. */
export const updateContactSchema = z
  .object({ phone: contactLine(1, 64).optional(), ...partialOf(contactFields) })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'name at least one field' });

function partialOf<T extends Record<string, z.ZodType>>(
  shape: T,
): { [K in keyof T]: z.ZodOptional<T[K]> } {
  const out: Record<string, z.ZodType> = {};
  for (const [key, schema] of Object.entries(shape)) out[key] = schema.optional();
  return out as { [K in keyof T]: z.ZodOptional<T[K]> };
}

/** The list query string: only cursor and limit, each at most once. Searching is a POST (searchContactsSchema). */
export const listContactsQuerySchema = z
  .object({
    cursor: contactLine(1, 900).optional(),
    limit: z
      .string()
      .regex(/^[0-9]{1,3}$/)
      .transform(Number)
      .pipe(z.number().int().min(1).max(100))
      .optional(),
  })
  .strict();

/** The body of a contact search: the text never appears in a URL, so not in logs or history either. */
export const searchContactsSchema = z
  .object({
    // Zod counts UTF-16 units; the service and the database count characters, at most MAX_QUERY_LENGTH.
    q: contactLine(0, 2 * MAX_QUERY_LENGTH),
    cursor: contactLine(1, 900).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();

const bad = (message: string): HttpError =>
  new HttpError({ status: 400, code: 'invalid_input', message });

/**
 * Parse the query string of GET .../contacts with a message that says what is wrong (a fixed sentence, never
 * the value): `q` belongs in the POST search body, any other name is unknown, a parameter may not repeat.
 */
export function parseListQuery(url: string): z.output<typeof listContactsQuerySchema> {
  const seen = new Set<string>();
  const raw: Record<string, string> = {};
  for (const [key, value] of new URL(url).searchParams) {
    if (key === 'q') {
      throw bad(
        'Searching moved to POST /api/agencies/{agencyId}/contacts/search; this endpoint lists only (cursor and limit).',
      );
    }
    if (key !== 'cursor' && key !== 'limit') {
      throw bad('Unknown query parameter; this endpoint accepts only cursor and limit.');
    }
    if (seen.has(key)) throw bad(`The ${key} parameter may be given only once.`);
    seen.add(key);
    raw[key] = value;
  }
  const result = listContactsQuerySchema.safeParse(raw);
  if (result.success) return result.data;
  const field = result.error.issues[0]?.path[0];
  throw bad(
    field === 'limit'
      ? 'limit must be a whole number from 1 to 100.'
      : 'cursor is not valid: use the next_cursor of the previous page.',
  );
}

/** Parse a URL's query string with `schema`, refusing a repeated parameter. */
export function parseQuery<S extends z.ZodType>(url: string, schema: S): z.output<S> {
  const seen = new Set<string>();
  const raw: Record<string, string> = {};
  for (const [key, value] of new URL(url).searchParams) {
    if (seen.has(key)) throw new DomainError('invalid_input');
    seen.add(key);
    raw[key] = value;
  }
  return schema.parse(raw);
}
