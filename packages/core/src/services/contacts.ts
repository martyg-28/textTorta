import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  classifyQuery,
  type Contact,
  type ContactPage,
} from '../contacts';
import { DomainError, contacts, isUuid } from '../db';
import type { ContactFields, Database, TenantClient } from '../db';
import { normalizePhone } from '../phone';
import { can, type Action } from '../rbac';
import { hasNoHiddenCharacters, isCleanText } from '../text';
import type { Actor } from './index';

/**
 * Contacts. A contact has no consent and is not messageable: nothing here (or in the table) records
 * permission to send, and a later eligibility check, not a contact's existence, decides who may be messaged.
 *
 * Reads need `contact.read` (every role); creating, changing and deleting need `contact.write` (owner and
 * admin). The check here is the first line of defence; app_contact_* re-check the role in SQL.
 */

function requireContactAction(client: TenantClient, action: Action): void {
  if (client.role === null || !can(client.role, action)) throw new DomainError('forbidden');
}

function uuidArg(value: unknown): string {
  if (!isUuid(value)) throw new DomainError('invalid_input');
  return value.toLowerCase();
}

const optionalText = (value: unknown): string | null | undefined => {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string' || !isCleanText(value) || !hasNoHiddenCharacters(value)) {
    throw new DomainError('invalid_input');
  }
  return value;
};

/** E.164 for whatever the person typed, or DomainError('invalid_phone') carrying the reason. */
export function phoneArg(value: unknown): string {
  if (typeof value !== 'string' || !isCleanText(value) || !hasNoHiddenCharacters(value)) {
    throw new DomainError('invalid_input');
  }
  const result = normalizePhone(value);
  if (!result.ok) throw new DomainError('invalid_phone', { reason: result.reason });
  return result.e164;
}

export interface ContactInput {
  /** Any common US format; stored as E.164. */
  phone: string;
  firstName?: string | null | undefined;
  lastName?: string | null | undefined;
  email?: string | null | undefined;
  company?: string | null | undefined;
  region?: string | null | undefined;
}

export interface ListContactsInput {
  /** The search box: a phone prefix, an email prefix, or words from a name or company. */
  q?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

type ContactChanges = Partial<{ [K in keyof ContactInput]: ContactInput[K] | undefined }>;

function toFields(input: ContactChanges): Partial<ContactFields> {
  const out: Partial<ContactFields> = {};
  if (input.phone !== undefined) out.phone = phoneArg(input.phone);
  for (const key of ['firstName', 'lastName', 'email', 'company', 'region'] as const) {
    const value = optionalText(input[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** One page of the agency's live contacts, newest first, or the matches of a search. Any active member. */
export async function listContacts(
  db: Database,
  actor: Actor,
  input: ListContactsInput = {},
): Promise<ContactPage> {
  const agencyId = uuidArg(actor.agencyId);
  const userId = uuidArg(actor.userId);
  const limit = input.limit ?? DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
    throw new DomainError('invalid_input');
  }
  if (input.cursor !== undefined && typeof input.cursor !== 'string') {
    throw new DomainError('invalid_input');
  }
  const query = classifyQuery(input.q);
  return db.withTenantRetry(agencyId, userId, async (client) => {
    requireContactAction(client, 'contact.read');
    return contacts.search(client, agencyId, query, input.cursor, limit);
  });
}

/** One contact of the agency; DomainError('not_found') for an unknown, deleted or other agency's id. */
export async function getContact(db: Database, actor: Actor, contactId: string): Promise<Contact> {
  const agencyId = uuidArg(actor.agencyId);
  const userId = uuidArg(actor.userId);
  const id = uuidArg(contactId);
  return db.withTenantRetry(agencyId, userId, async (client) => {
    requireContactAction(client, 'contact.read');
    const found = await contacts.get(client, agencyId, id);
    if (found === null) throw new DomainError('not_found');
    return found;
  });
}

/**
 * Create a contact. The phone is normalised here (invalid_phone with a reason); the database validates it
 * again and refuses a duplicate live number in the agency with contact_exists, which says nothing about any
 * other agency.
 */
export async function createContact(
  db: Database,
  actor: Actor,
  input: ContactInput,
): Promise<Contact> {
  const agencyId = uuidArg(actor.agencyId);
  const userId = uuidArg(actor.userId);
  return db.withTenantRetry(agencyId, userId, async (client) => {
    requireContactAction(client, 'contact.write');
    const id = await contacts.create(client, toFields(input) as ContactFields);
    const created = await contacts.get(client, agencyId, id);
    if (created === null) throw new Error('created contact is not readable');
    return created;
  });
}

/** Change fields of a contact; only the keys present change, and null or blank clears an optional field. */
export async function updateContact(
  db: Database,
  actor: Actor,
  contactId: string,
  changes: ContactChanges,
): Promise<Contact> {
  const agencyId = uuidArg(actor.agencyId);
  const userId = uuidArg(actor.userId);
  const id = uuidArg(contactId);
  const fields = toFields(changes);
  if (Object.keys(fields).length === 0) throw new DomainError('invalid_input');
  return db.withTenantRetry(agencyId, userId, async (client) => {
    requireContactAction(client, 'contact.write');
    await contacts.update(client, id, fields);
    const updated = await contacts.get(client, agencyId, id);
    if (updated === null) throw new DomainError('not_found');
    return updated;
  });
}

/** Soft-delete a contact. DomainError('not_found') when there is no live contact with that id here. */
export async function deleteContact(db: Database, actor: Actor, contactId: string): Promise<void> {
  const agencyId = uuidArg(actor.agencyId);
  const userId = uuidArg(actor.userId);
  const id = uuidArg(contactId);
  await db.withTenantRetry(agencyId, userId, async (client) => {
    requireContactAction(client, 'contact.write');
    await contacts.remove(client, id);
  });
}
