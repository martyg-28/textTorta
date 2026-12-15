import { expect, test } from '@playwright/test';

const SIGN_IN = '/api/auth/login';

test.describe('landing page', () => {
  test('shows the headline, the strip and the two entry links', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      'Text your whole list before lunch.',
    );
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(
      page.getByText('Sending is switched off until your number and use case are approved'),
    ).toBeVisible();
    await expect(page.getByText('Example message')).toBeVisible();
    await expect(page.getByText(/Reply YES, or STOP to opt out/)).toBeVisible();
    const signIn = page.getByRole('link', { name: 'Sign in' });
    await expect(signIn).toHaveCount(1);
    await expect(signIn).toHaveAttribute('href', SIGN_IN);
    await expect(page.getByRole('link', { name: 'Start an agency' })).toHaveAttribute(
      'href',
      SIGN_IN,
    );
    await expect(page.getByRole('link', { name: 'How it works' })).toHaveAttribute('href', '#how');
    await expect(page.getByRole('link', { name: 'What it costs' })).toHaveAttribute(
      'href',
      '#costs',
    );
    await expect(page.locator('#costs')).toContainText('Planned');
  });

  for (const [width, height] of [
    [390, 800],
    [768, 1024],
    [1440, 900],
  ] as const) {
    test(`does not scroll sideways at ${width}x${height}`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width, height } });
      const page = await context.newPage();
      await page.goto('/');
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      const [scrollWidth, clientWidth] = await page.evaluate<[number, number]>(
        '[document.documentElement.scrollWidth, document.documentElement.clientWidth]',
      );
      expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
      await context.close();
    });
  }

  test('fonts come from this origin and nothing leaves it; no CSP violation', async ({
    page,
    baseURL,
  }) => {
    const origin = new URL(baseURL ?? '').origin;
    const fonts: { url: string; status: number }[] = [];
    const foreign: string[] = [];
    const consoleErrors: string[] = [];
    page.on('request', (r) => {
      if (/^https?:/.test(r.url()) && new URL(r.url()).origin !== origin) foreign.push(r.url());
    });
    page.on('response', (r) => {
      if (/\.(woff2?|ttf|otf)(\?|$)/.test(r.url())) {
        fonts.push({ url: r.url(), status: r.status() });
      }
    });
    page.on('console', (m) => {
      if (m.type() === 'error' || /content security policy/i.test(m.text())) {
        consoleErrors.push(m.text());
      }
    });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    // Fonts are loaded when the page uses them.
    await page.evaluate('document.fonts.ready.then(() => true)');
    expect(fonts.length).toBeGreaterThanOrEqual(2);
    for (const font of fonts) {
      expect(new URL(font.url).origin).toBe(origin);
      expect(font.status).toBe(200);
    }
    expect(foreign).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('?error=signin_failed shows the alert', async ({ page }) => {
    await page.goto('/?error=signin_failed');
    await expect(page.getByRole('alert').filter({ hasText: 'Sign-in' })).toHaveText(
      'Sign-in did not complete. Please try again.',
    );
  });
});
