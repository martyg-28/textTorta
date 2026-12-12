import { expect, test } from '@playwright/test';
import { USERS } from '../support/users';
import { signIn } from './helpers';

test('G6: the team page marks an address the identity provider has not verified', async ({
  browser,
}) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, USERS.unverifiedOwner);
  await expect(page).toHaveURL(/\/onboarding$/);
  await page.getByLabel('Agency name').fill('Unverified Owner Agency');
  await page.getByRole('button', { name: 'Create agency' }).click();
  await expect(page).toHaveURL(/\/team$/);
  const row = page.getByTestId('member-row').filter({ hasText: USERS.unverifiedOwner.email });
  await expect(row.getByTestId('unverified-badge')).toHaveText('unverified');

  // The same API the page uses.
  const agencyId = (
    (await (await page.request.get('/api/me')).json()) as {
      activeAgencyId: string;
    }
  ).activeAgencyId;
  const members = (await (await page.request.get(`/api/agencies/${agencyId}/members`)).json()) as {
    members: { email: string; emailVerified: boolean }[];
  };
  expect(members.members).toEqual([
    expect.objectContaining({ email: USERS.unverifiedOwner.email, emailVerified: false }),
  ]);
  await context.close();
});
