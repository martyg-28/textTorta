import { expect, test, type Page } from '@playwright/test';
import { USERS } from '../support/users';
import { signIn, stackInfo } from './helpers';

const AGENCY = 'Torta Contacts Agency';

async function addContact(
  page: Page,
  fields: { phone: string; first?: string; last?: string; email?: string; company?: string },
): Promise<void> {
  await page.getByRole('button', { name: 'Add contact' }).click();
  const form = page.getByRole('form', { name: 'Add contact' });
  await form.getByLabel('Phone').fill(fields.phone);
  if (fields.first !== undefined) await form.getByLabel('First name').fill(fields.first);
  if (fields.last !== undefined) await form.getByLabel('Last name').fill(fields.last);
  if (fields.email !== undefined) await form.getByLabel('Email').fill(fields.email);
  if (fields.company !== undefined) await form.getByLabel('Company').fill(fields.company);
  await form.getByRole('button', { name: 'Save contact' }).click();
}

test('C7: an owner adds, searches, edits and deletes contacts; an agent can only look', async ({
  browser,
}) => {
  const ownerContext = await browser.newContext();
  const owner = await ownerContext.newPage();

  await signIn(owner, USERS.contactsOwner);
  await expect(owner).toHaveURL(/\/onboarding$/);
  await owner.getByLabel('Agency name').fill(AGENCY);
  await owner.getByRole('button', { name: 'Create agency' }).click();
  await expect(owner).toHaveURL(/\/team$/);

  // The navigation reaches the contacts page, which starts empty and offers adding.
  await owner
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'Contacts' })
    .click();
  await expect(owner).toHaveURL(/\/contacts$/);
  await expect(owner.getByRole('heading', { name: 'Contacts', level: 1 })).toBeVisible();
  await expect(owner.getByTestId('contacts-empty')).toBeVisible();
  await expect(owner.getByText(/no consent recorded and cannot be messaged/)).toBeVisible();
  await expect(owner.getByRole('button', { name: /send|message/i })).toHaveCount(0);

  // A bad number is refused with a clear message and nothing is added.
  await addContact(owner, { phone: '12345' });
  await expect(owner.locator('#add-error')).toContainText('10 digits');
  await owner.getByRole('button', { name: 'Cancel' }).click();

  await addContact(owner, {
    phone: '415-555-0123',
    first: 'Ada',
    last: 'Lovelace',
    email: 'ada@analytical.example',
    company: 'Analytical Engines',
  });
  await expect(owner.getByTestId('contact-row')).toHaveCount(1);
  await addContact(owner, { phone: '(212) 555-0188', first: 'Grace', last: 'Hopper' });
  await expect(owner.getByTestId('contact-row')).toHaveCount(2);
  const ada = owner.getByTestId('contact-row').filter({ hasText: 'Lovelace' });
  await expect(ada).toContainText('(415) 555-0123');
  await expect(ada).toContainText('Added by hand');

  // A duplicate number in this agency is a 409 with a visible message.
  await addContact(owner, { phone: '4155550123' });
  await expect(owner.locator('#add-error')).toContainText(/already/i);
  await owner.getByRole('button', { name: 'Cancel' }).click();

  // Search by name and by phone.
  await owner.getByLabel('Search by name, phone or email').fill('hopp');
  await owner.getByRole('button', { name: 'Search' }).click();
  await expect(owner.getByTestId('contact-row')).toHaveCount(1);
  await expect(owner.getByTestId('contact-row')).toContainText('Grace');
  await owner.getByLabel('Search by name, phone or email').fill('(415) 555');
  await owner.getByRole('button', { name: 'Search' }).click();
  await expect(owner.getByTestId('contact-row')).toHaveCount(1);
  await expect(owner.getByTestId('contact-row')).toContainText('Ada');
  // A word from the middle of a name is found, and what was typed is never in the page URL.
  await owner.getByLabel('Search by name, phone or email').fill('opper');
  await owner.getByRole('button', { name: 'Search' }).click();
  await expect(owner.getByTestId('contact-row')).toHaveCount(1);
  await expect(owner.getByTestId('contact-row')).toContainText('Grace');
  expect(owner.url()).not.toContain('opper');
  await expect(owner.getByTestId('contacts-partial')).toHaveCount(0);
  // Two letters: the names that start with them are found, the search inside words is skipped, and the page
  // says so in plain words.
  await owner.getByLabel('Search by name, phone or email').fill('gr');
  await owner.getByRole('button', { name: 'Search' }).click();
  await expect(owner.getByTestId('contact-row')).toHaveCount(1);
  await expect(owner.getByTestId('contact-row')).toContainText('Grace');
  await expect(owner.getByTestId('contacts-partial')).toHaveText(
    'Showing the best matches. Narrow your search to see more.',
  );
  // One character is too short: the message is shown.
  await owner.getByLabel('Search by name, phone or email').fill('g');
  await owner.getByRole('button', { name: 'Search' }).click();
  await expect(owner.locator('p[role="alert"]')).toContainText('Type at least 2 characters');
  await owner.getByLabel('Search by name, phone or email').fill('nobody');
  await owner.getByRole('button', { name: 'Search' }).click();
  await expect(owner.getByTestId('contacts-empty')).toContainText('No contacts match');
  // An empty page that has a next one is not "no match": the search is not finished.
  await owner.route('**/contacts/search', (route) =>
    route.fulfill({ json: { items: [], next_cursor: 'more', partial: false } }),
  );
  await owner.getByRole('button', { name: 'Search' }).click();
  await expect(owner.getByTestId('contacts-empty')).toContainText('Still searching…');
  await expect(owner.getByRole('button', { name: 'Next' })).toBeEnabled();
  await owner.unroute('**/contacts/search');
  await expect(owner.getByText(/Phone search matches from the start/)).toBeVisible();
  await owner.getByRole('button', { name: 'Clear' }).click();
  await expect(owner.getByTestId('contact-row')).toHaveCount(2);

  // On a narrow screen the table scrolls in its own box, the page does not, and a number stays on one line.
  const size = owner.viewportSize();
  await owner.setViewportSize({ width: 390, height: 800 });
  expect(
    await owner.evaluate<number>(
      'document.documentElement.scrollWidth - document.documentElement.clientWidth',
    ),
  ).toBeLessThanOrEqual(0);
  const phone = owner.getByRole('cell', { name: '(415) 555-0123', exact: true });
  await expect(phone).toHaveCSS('white-space', 'nowrap');
  // A long unbroken query in the results heading wraps instead of widening the page.
  await owner
    .getByLabel('Search by name, phone or email')
    .fill('christopher.hernandez@insurance-group.example');
  await owner.getByRole('button', { name: 'Search' }).click();
  await expect(owner.locator('#contacts-heading')).toContainText('christopher.hernandez');
  expect(
    await owner.evaluate<number>(
      'document.documentElement.scrollWidth - document.documentElement.clientWidth',
    ),
  ).toBeLessThanOrEqual(0);
  await owner.getByRole('button', { name: 'Clear' }).click();
  await expect(owner.getByTestId('contact-row')).toHaveCount(2);
  if (size !== null) await owner.setViewportSize(size);

  // Edit.
  await owner.getByRole('button', { name: 'Edit (415) 555-0123' }).click();
  const edit = owner.getByRole('form', { name: 'Edit contact' });
  await edit.getByLabel('Company').fill('Difference Engines');
  await edit.getByLabel('Region').selectOption('CA');
  await edit.getByRole('button', { name: 'Save changes' }).click();
  await expect(owner.getByTestId('contact-row').filter({ hasText: 'Lovelace' })).toContainText(
    'Difference Engines',
  );
  await expect(owner.getByTestId('contact-row').filter({ hasText: 'Lovelace' })).toContainText(
    'CA',
  );

  // An agent joins by invitation.
  await owner.goto('/team');
  await owner.getByLabel('Email address').fill(USERS.contactsAgent.email);
  await owner.getByLabel('Role').selectOption('agent');
  await owner.getByRole('button', { name: 'Create invitation' }).click();
  const link = await owner.getByLabel('Invitation link').inputValue();
  const agentContext = await browser.newContext();
  const agent = await agentContext.newPage();
  await agent.goto(link);
  await agent.getByRole('link', { name: 'Sign in to continue' }).click();
  await agent.getByRole('link', { name: USERS.contactsAgent.email }).click();
  await agent.getByRole('button', { name: 'Accept invitation' }).click();
  await expect(agent).toHaveURL(/\/team$/);

  // The agent sees the list and can search, but has no write controls.
  await agent
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'Contacts' })
    .click();
  await expect(agent.getByTestId('contact-row')).toHaveCount(2);
  await expect(agent.getByRole('button', { name: 'Add contact' })).toHaveCount(0);
  await expect(agent.getByRole('button', { name: /^Edit/ })).toHaveCount(0);
  await expect(agent.getByRole('button', { name: /^Delete/ })).toHaveCount(0);
  await expect(agent.getByRole('columnheader', { name: 'Actions' })).toHaveCount(0);
  await agent.getByLabel('Search by name, phone or email').fill('grace');
  await agent.getByRole('button', { name: 'Search' }).click();
  await expect(agent.getByTestId('contact-row')).toHaveCount(1);

  // Calling the API directly gets 403, and nothing changes.
  const { base } = stackInfo();
  const agencyId = await owner.evaluate(async () => {
    const me = (await (await fetch('/api/me')).json()) as { memberships: { agencyId: string }[] };
    return me.memberships[0]?.agencyId ?? '';
  });
  expect(agencyId).not.toBe('');
  const api = `/api/agencies/${agencyId}/contacts`;
  const headers = { Origin: base };
  const created = await agent.request.post(api, { headers, data: { phone: '4155550199' } });
  expect(created.status()).toBe(403);
  const list = await agent.request.get(api);
  expect(list.status()).toBe(200);
  const rows = ((await list.json()) as { items: { id: string }[] }).items;
  const first = rows[0]?.id ?? '';
  expect(
    (await agent.request.patch(`${api}/${first}`, { headers, data: { company: 'x' } })).status(),
  ).toBe(403);
  expect((await agent.request.delete(`${api}/${first}`, { headers })).status()).toBe(403);

  // Delete as the owner, in two steps.
  await owner.goto('/contacts');
  await owner.getByRole('button', { name: 'Delete (212) 555-0188' }).click();
  await owner.getByRole('button', { name: 'Confirm delete (212) 555-0188' }).click();
  await expect(owner.getByTestId('contact-row')).toHaveCount(1);
  await expect(owner.getByTestId('contact-row')).not.toContainText('Grace');
  await agent.reload();
  await expect(agent.getByTestId('contact-row')).toHaveCount(1);
});
