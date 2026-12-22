import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { createWebhookSigner, inboundEvent } from '../../packages/core/src/testing/telnyx';
import { USERS } from '../support/users';
import { signIn, stackInfo } from './helpers';

const CONTACT = '+13125559100';
const shots = process.env.E2E_SCREENSHOT_DIR ?? path.join(tmpdir(), 'texttorta-e2e-screenshots');

async function shot(page: Page, name: string): Promise<void> {
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: true });
}

/** Deliver an inbound message as the provider would: signed, with no cookie. */
async function text(request: APIRequestContext, to: string, body: string): Promise<void> {
  const signer = createWebhookSigner(stackInfo().webhookKey);
  const event = inboundEvent({ from: CONTACT, to, text: body });
  const res = await request.post('/api/webhooks/telnyx', {
    headers: { ...signer.headers(event), 'Content-Type': 'application/json' },
    data: event,
  });
  expect([res.status(), await res.json()]).toEqual([200, { received: true, outcome: 'applied' }]);
}

test('inbox: order a number, receive live, assign, reply held, STOP blocks the next reply', async ({
  page,
  request,
}) => {
  await signIn(page, USERS.inboxOwner);
  await page.getByLabel('Agency name').fill('Torta Inbox Agency');
  await page.getByRole('button', { name: 'Create agency' }).click();
  await expect(page).toHaveURL(/\/team$/);

  await page.getByRole('link', { name: 'Numbers' }).click();
  await expect(page.getByRole('heading', { name: 'Numbers', exact: true })).toBeVisible();
  await page.getByLabel('Area code').fill('312');
  await page.getByRole('button', { name: 'Search' }).click();
  const offer = page.getByTestId('available-row').first();
  const number = await offer.locator('td').first().innerText();
  await offer.getByRole('button', { name: 'Order' }).click();
  await expect(page.getByTestId('number-row')).toContainText(number);
  await expect(page.getByTestId('number-row')).toContainText('Active');
  await shot(page, '1-numbers');

  await page.getByRole('link', { name: 'Inbox' }).click();
  await expect(page.getByTestId('held-banner')).toContainText('not sent');
  await expect(page.getByTestId('held-banner')).toContainText('are not sent later');
  await expect(page.getByTestId('live-status')).toHaveText('Live updates on');
  await expect(page.getByText('No conversations yet')).toBeVisible();

  // It appears without a reload.
  await text(request, number, 'Hi, can you quote a family plan?');
  const conversation = page.getByTestId('conversation');
  await expect(conversation).toContainText(CONTACT);
  await expect(conversation).toContainText('can you quote');
  await shot(page, '2-inbound-live');

  await conversation.click();
  await expect(page.getByTestId('message')).toContainText('Received');
  await page.getByLabel('Assigned to').selectOption({ label: USERS.inboxOwner.email });
  await expect(conversation).toContainText(`Assigned to ${USERS.inboxOwner.email}`);

  await page.getByLabel('Reply').fill('Happy to. What is your ZIP code?');
  await page.getByRole('button', { name: 'Send' }).click();
  const reply = page.getByTestId('message').filter({ hasText: 'ZIP code' });
  await expect(reply.getByTestId('message-status')).toContainText(
    'Held, not sent: live sending is switched off',
  );
  await expect(reply).not.toContainText('Delivered');
  await shot(page, '3-reply-held');

  await text(request, number, 'STOP');
  await expect(page.getByTestId('blocked-banner')).toBeVisible();
  await expect(page.getByLabel('Reply')).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled();
  await expect(
    page.getByTestId('message').filter({ hasText: 'Automatic opt-out confirmation' }),
  ).toContainText('Held, not sent');
  // The open conversation is marked read, including what arrived while it was open.
  await expect(page.getByTestId('unread')).toHaveCount(0);
  await shot(page, '4-opted-out');

  // The server refuses it too, not only the disabled button.
  const refused = await page.evaluate(async () => {
    const me = (await (await fetch('/api/me')).json()) as { activeAgencyId: string };
    const base = `/api/agencies/${me.activeAgencyId}/conversations`;
    const list = (await (await fetch(base)).json()) as { conversations: { id: string }[] };
    const res = await fetch(`${base}/${list.conversations[0]?.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'still there?' }),
    });
    return [res.status, ((await res.json()) as { error: { code: string } }).error.code];
  });
  expect(refused).toEqual([409, 'recipient_suppressed']);

  // On a phone neither page scrolls sideways, even with a long preview, a long word and an open thread.
  await text(request, number, `Could you also tell me ${'about the family plan '.repeat(8)}`);
  await text(request, number, 'x'.repeat(200));
  await expect(page.getByTestId('conversation')).toContainText('xxxx');
  await page.setViewportSize({ width: 390, height: 844 });
  const noOverflow = () =>
    expect
      .poll(() =>
        page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        ),
      )
      .toBeLessThanOrEqual(0);
  await noOverflow();
  await page.goto('/inbox');
  await expect(page.getByTestId('conversation')).toContainText('xxxx');
  await noOverflow();
  await page.getByTestId('conversation').click();
  await expect(page.getByTestId('message').first()).toBeVisible();
  await noOverflow();
  await shot(page, '5-phone-inbox');
  await page.goto('/numbers');
  await expect(page.getByTestId('number-row')).toContainText('Active');
  await noOverflow();
  await page.getByLabel('Area code').fill('312');
  await page.getByRole('button', { name: 'Search' }).click();
  await expect(page.getByTestId('available-row').first()).toBeVisible();
  await noOverflow();
});

test('the webhook body limit is 256 KiB on the production server', async ({ request }) => {
  const post = async (size: number) =>
    (
      await request.post('/api/webhooks/telnyx', {
        headers: { 'Content-Type': 'application/json' },
        data: Buffer.alloc(size, 'x'),
      })
    ).status();
  // Far above the JSON API's limit, the body reaches the route (and fails only for want of a signature).
  expect(await post(200 * 1024)).toBe(401);
  expect(await post(256 * 1024 + 1)).toBe(413);
  expect(await post(400 * 1024)).toBe(413);
});
