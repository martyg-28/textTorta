import { expect, test, type Page } from '@playwright/test';
import { USERS } from '../support/users';
import { BANNER, ownerSql, signIn } from './helpers';

const AGENCY = 'Torta Errors Agency';

/** The owner's page and the link of an invitation created for `email`. */
async function createInvite(ownerPage: Page, email: string) {
  await ownerPage.getByLabel('Email address').fill(email);
  await ownerPage.getByRole('button', { name: 'Create invitation' }).click();
  await expect(ownerPage.getByTestId('invite-result')).toContainText(
    `Invitation created for ${email}`,
  );
  return ownerPage.getByLabel('Invitation link').inputValue();
}

test('B5: every way an invitation can fail has its own clear message, and success joins', async ({
  browser,
}) => {
  const ownerContext = await browser.newContext();
  const owner = await ownerContext.newPage();
  await signIn(owner, USERS.errOwner);
  await owner.getByLabel('Agency name').fill(AGENCY);
  await owner.getByRole('button', { name: 'Create agency' }).click();
  await expect(owner.getByTestId('agency-name')).toHaveText(AGENCY);

  const forStranger = await createInvite(owner, 'someone.else@e2e.example');
  const forUnverified = await createInvite(owner, USERS.errUnverified.email);
  const forLate = await createInvite(owner, USERS.errLate.email);
  const forRevoked = await createInvite(owner, USERS.errRevoked.email);
  const forCognitoStyle = await createInvite(owner, USERS.errCognitoStyle.email);

  async function visit(user: (typeof USERS)[keyof typeof USERS], link: string) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await signIn(page, user, link);
    return { page, context };
  }

  // A signed-in user whose address is not the invited one.
  {
    const { page, context } = await visit(USERS.errStranger, forStranger);
    await expect(page.getByTestId('invite-problem')).toContainText(
      'sent to a different email address than the one you are signed in with',
    );
    await expect(page.getByRole('button', { name: 'Accept invitation' })).toHaveCount(0);
    await context.close();
  }

  // The right address, but the identity provider has not verified it.
  {
    const { page, context } = await visit(USERS.errUnverified, forUnverified);
    await expect(page.getByTestId('invite-problem')).toContainText(
      'not verified by your identity provider',
    );
    await expect(page.getByRole('button', { name: 'Accept invitation' })).toHaveCount(0);
    await context.close();
  }

  // Expired: the invitation is aged in the database, the page says so.
  await ownerSql("update invites set expires_at = now() - interval '1 minute' where email = $1", [
    USERS.errLate.email,
  ]);
  {
    const { page, context } = await visit(USERS.errLate, forLate);
    await expect(page.getByTestId('invite-problem')).toContainText('This invitation has expired.');
    await context.close();
  }

  // Revoked by the owner through the UI.
  await owner.reload();
  await owner
    .getByRole('button', { name: `Revoke invitation for ${USERS.errRevoked.email}` })
    .click();
  await expect(
    owner.getByTestId('invite-row').filter({ hasText: USERS.errRevoked.email }),
  ).toHaveCount(0);
  {
    const { page, context } = await visit(USERS.errRevoked, forRevoked);
    await expect(page.getByTestId('invite-problem')).toContainText('This invitation was revoked.');
    await context.close();
  }

  // An unknown token.
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    const response = await page.goto('/invite/' + 'A'.repeat(43));
    expect(response?.status()).toBe(404);
    await expect(
      page.getByRole('heading', { name: 'This invitation link is not valid' }),
    ).toBeVisible();
    await context.close();
  }

  // Success with an identity provider that sends email_verified as the string "true" (as Cognito does),
  // then a second use of the same link says it was already used.
  {
    const { page, context } = await visit(USERS.errCognitoStyle, forCognitoStyle);
    await page.getByRole('button', { name: 'Accept invitation' }).click();
    await expect(page).toHaveURL(/\/team$/);
    await expect(page.getByTestId('your-role')).toHaveText('Your role: Agent');
    await expect(page.getByTestId('live-messaging-banner')).toContainText(BANNER);
    await page.goto(forCognitoStyle);
    await expect(page.getByTestId('invite-problem')).toContainText(
      'This invitation has already been used.',
    );
    await context.close();
  }

  await ownerContext.close();
});
