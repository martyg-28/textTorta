import { expect, test } from '@playwright/test';
import { USERS } from '../support/users';
import { signIn } from './helpers';

test('G2: after sign-out a copied session cookie is dead in another browser context', async ({
  browser,
}) => {
  const first = await browser.newContext();
  const page = await first.newPage();
  await signIn(page, USERS.logoutUser);
  const cookies = await first.cookies();
  expect(cookies.some((c) => c.name.endsWith('tt_session'))).toBe(true);

  // A second browser holding a copy of the cookie (another device, or a thief).
  const other = await browser.newContext();
  await other.addCookies(cookies);
  expect((await other.request.get('/api/me')).status()).toBe(200);

  await page.goto('/onboarding');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();

  expect((await other.request.get('/api/me')).status()).toBe(401);
  // And signing in again works.
  await signIn(page, USERS.logoutUser);
  expect((await page.request.get('/api/me')).status()).toBe(200);
  await first.close();
  await other.close();
});
