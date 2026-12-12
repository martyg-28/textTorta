import { expect, test } from '@playwright/test';
import { USERS } from '../support/users';
import { BANNER, signIn } from './helpers';

const AGENCY = 'Torta Journey Agency';

test('B7: owner creates an agency and invites an agent, who joins and is then removed', async ({
  browser,
}) => {
  const ownerContext = await browser.newContext();
  const owner = await ownerContext.newPage();

  // A new user signs in. They have no agency, so they land on onboarding.
  await signIn(owner, USERS.journeyOwner);
  await expect(owner).toHaveURL(/\/onboarding$/);
  await expect(owner.getByRole('heading', { name: 'Create your agency' })).toBeVisible();
  await expect(owner.getByTestId('live-messaging-banner')).toContainText(BANNER);
  await expect(owner.getByTestId('signed-in-as')).toContainText(USERS.journeyOwner.email);

  // An invisible-only name is refused with a visible message; a real one creates the agency.
  await owner.getByLabel('Agency name').fill('\u200b\u00a0\u2060');
  await owner.getByRole('button', { name: 'Create agency' }).click();
  await expect(owner.locator('#agency-name-error')).toContainText('at least one visible character');
  await owner.getByLabel('Agency name').fill(AGENCY);
  await owner.getByRole('button', { name: 'Create agency' }).click();

  // They land on the team page as owner, with all the controls.
  await expect(owner).toHaveURL(/\/team$/);
  await expect(owner.getByRole('heading', { name: 'Team' })).toBeVisible();
  await expect(owner.getByTestId('agency-name')).toHaveText(AGENCY);
  await expect(owner.getByTestId('your-role')).toHaveText('Your role: Owner');
  await expect(owner.getByTestId('live-messaging-banner')).toHaveText(
    'Live messaging is disabled for this agency.',
  );
  await expect(owner.getByRole('heading', { name: 'Invite someone' })).toBeVisible();
  const ownerRow = owner.getByTestId('member-row').filter({ hasText: USERS.journeyOwner.email });
  await expect(ownerRow).toContainText('Owner');
  await expect(ownerRow).toContainText('(you)');

  // Invite an agent and receive the link, with the notice that no email is sent.
  await owner.getByLabel('Email address').fill(USERS.journeyAgent.email);
  await owner.getByLabel('Role').selectOption('agent');
  await owner.getByRole('button', { name: 'Create invitation' }).click();
  const result = owner.getByTestId('invite-result');
  await expect(result).toContainText(`Invitation created for ${USERS.journeyAgent.email}`);
  await expect(result).toContainText(
    'Email delivery is not implemented yet: nothing has been sent',
  );
  const link = await owner.getByLabel('Invitation link').inputValue();
  expect(link).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/invite\/[A-Za-z0-9_-]{43}$/);
  await expect(owner.getByTestId('invite-row')).toContainText(USERS.journeyAgent.email);

  // A second browser context: the invited, verified user opens the link, signs in and accepts.
  const agentContext = await browser.newContext();
  const agent = await agentContext.newPage();
  await agent.goto(link);
  await expect(agent.getByRole('heading', { name: `Join ${AGENCY} as an agent` })).toBeVisible();
  await agent.getByRole('link', { name: 'Sign in to continue' }).click();
  await agent.getByRole('link', { name: USERS.journeyAgent.email }).click();
  // The sign-in returns to the invitation, not to the landing page.
  await expect(agent).toHaveURL(link);
  await expect(agent.getByTestId('signed-in-as')).toContainText(USERS.journeyAgent.email);
  await agent.getByRole('button', { name: 'Accept invitation' }).click();

  // The agent sees the team page without any management controls, and the banner.
  await expect(agent).toHaveURL(/\/team$/);
  await expect(agent.getByTestId('agency-name')).toHaveText(AGENCY);
  await expect(agent.getByTestId('your-role')).toHaveText('Your role: Agent');
  await expect(agent.getByTestId('live-messaging-banner')).toContainText(BANNER);
  await expect(agent.getByTestId('member-row')).toHaveCount(2);
  await expect(
    agent.getByTestId('member-row').filter({ hasText: USERS.journeyOwner.email }),
  ).toContainText('Owner');
  await expect(agent.getByRole('heading', { name: 'Invite someone' })).toHaveCount(0);
  await expect(agent.getByRole('heading', { name: 'Pending invitations' })).toHaveCount(0);
  await expect(agent.getByLabel('Email address')).toHaveCount(0);
  await expect(agent.getByRole('button', { name: /^Remove/ })).toHaveCount(0);
  await expect(agent.getByRole('button', { name: /^Change role/ })).toHaveCount(0);
  await expect(agent.getByRole('columnheader', { name: 'Actions' })).toHaveCount(0);

  // The owner sees the agent as a member, with controls for them and none for themselves.
  await owner.reload();
  await expect(owner.getByTestId('member-row')).toHaveCount(2);
  await expect(owner.getByTestId('invite-row')).toHaveCount(0);
  await expect(
    owner.getByRole('button', { name: `Remove ${USERS.journeyOwner.email}` }),
  ).toHaveCount(0);
  await expect(
    owner.getByRole('combobox', { name: `Role for ${USERS.journeyAgent.email}` }),
  ).toHaveValue('agent');

  // The owner removes the agent (two clicks: remove, then confirm).
  await owner.getByRole('button', { name: `Remove ${USERS.journeyAgent.email}` }).click();
  await owner.getByRole('button', { name: `Confirm remove ${USERS.journeyAgent.email}` }).click();
  await expect(owner.getByTestId('member-row')).toHaveCount(1);
  await expect(owner.getByTestId('member-row')).not.toContainText(USERS.journeyAgent.email);

  // The agent's next page load is refused, with the same still-valid session cookie.
  const refused = await agent.goto('/team');
  expect(refused?.status()).toBe(403);
  await expect(
    agent.getByRole('heading', { name: 'You do not have access to this agency' }),
  ).toBeVisible();
  await expect(agent.getByText(AGENCY)).toHaveCount(0);
  const api = await agent.request.get('/api/agencies/' + link.split('/').at(-1));
  expect([400, 403]).toContain(api.status());
  const me = await agent.request.get('/api/me');
  expect(me.status()).toBe(200);
  expect(((await me.json()) as { memberships: unknown[] }).memberships).toEqual([]);

  await ownerContext.close();
  await agentContext.close();
});
