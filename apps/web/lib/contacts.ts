import { formatPhone, type Contact } from '@texttorta/core';

/** The wire shape of a contact. `phoneDisplay` is formatted here so the browser needs no phone code. */
export function contactJson(contact: Contact) {
  return {
    id: contact.id,
    phone: contact.phone,
    phoneDisplay: formatPhone(contact.phone),
    firstName: contact.firstName,
    lastName: contact.lastName,
    email: contact.email,
    company: contact.company,
    region: contact.region,
    source: contact.source,
    createdAt: contact.createdAt.toISOString(),
    updatedAt: contact.updatedAt.toISOString(),
  };
}
