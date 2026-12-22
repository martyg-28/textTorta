/// <reference lib="dom" />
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

  test('says plainly that the features are in development and states no price', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(
      page.getByText(
        'The shared inbox is built; live sending is pending provider approval. List upload, screening and campaigns are still in development. Live messaging is off.',
      ),
    ).toBeVisible();
    await expect(page.getByText('How it will work — in development')).toBeVisible();
    await expect(page.getByText('Planned — not priced yet')).toBeVisible();
    await expect(page.getByText('Pricing is not set.')).toBeVisible();
    const text = await page.locator('main').innerText();
    expect(text).not.toContain('$');
    expect(text).not.toMatch(/\d\s*(¢|cents?\b|USD)/i);
    expect(text).not.toMatch(/(¢|USD)\s*\d/i);
  });

  for (const [width, height, query] of [
    [320, 700, ''],
    [390, 800, ''],
    [768, 1024, ''],
    [1200, 800, ''],
    [1440, 900, ''],
    [390, 800, '?error=signin_failed'],
    [1200, 800, '?error=signin_failed'],
  ] as const) {
    test(`does not scroll sideways or spill at ${width}x${height}${query}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.goto(`/${query}`);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      const result = await page.evaluate(() => {
        const client = document.documentElement.clientWidth;
        const spill: string[] = [];
        for (const el of document.body.querySelectorAll('*')) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.right > client + 0.5 || r.left < -0.5) {
            spill.push(`${el.tagName}.${String(el.className)} ${r.left}..${r.right}`);
          }
        }
        return { scroll: document.documentElement.scrollWidth, client, spill };
      });
      expect(result.scroll).toBeLessThanOrEqual(result.client);
      expect(result.spill).toEqual([]);
    });
  }

  for (const width of [1200, 1440]) {
    test(`the headline does not overflow and stays on three lines at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/');
      const h1 = page.getByRole('heading', { level: 1 });
      await expect(h1).toBeVisible();
      const m = await h1.evaluate((el) => {
        const lh = parseFloat(getComputedStyle(el).lineHeight);
        return { scroll: el.scrollWidth, client: el.clientWidth, lines: el.clientHeight / lh };
      });
      expect(m.scroll).toBeLessThanOrEqual(m.client);
      expect(Math.round(m.lines)).toBeLessThanOrEqual(3);
    });
  }

  for (const [width, enlarge] of [
    [1200, false],
    [1280, false],
    [1440, false],
    [1280, true],
  ] as const) {
    test(`the button never meets the phone at ${width}px${enlarge ? ' with 200% text' : ''}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/');
      if (enlarge) await page.addStyleTag({ content: 'html{font-size:200%}' });
      const h1 = page.getByRole('heading', { level: 1 });
      await expect(h1).toBeVisible();
      const m = await page.evaluate(() => {
        const box = (sel: string) => {
          const r = document.querySelector(sel)?.getBoundingClientRect();
          if (r === undefined) throw new Error(sel);
          return { l: r.left, r: r.right, t: r.top, b: r.bottom };
        };
        const h = document.querySelector('h1');
        return {
          button: box('main a[href="/api/auth/login"]'),
          phone: box('figure > div'),
          h1: { scroll: h?.scrollWidth ?? 0, client: h?.clientWidth ?? 0 },
        };
      });
      expect(m.h1.scroll).toBeLessThanOrEqual(m.h1.client);
      const b = m.button;
      const p = m.phone;
      const overlap = b.l < p.r && b.r > p.l && b.t < p.b && b.b > p.t;
      expect(overlap).toBe(false);
    });
  }

  test('fonts come from this origin, are actually used, and nothing leaves it', async ({
    page,
    baseURL,
  }) => {
    const origin = new URL(baseURL ?? '').origin;
    const fonts: { url: string; status: number }[] = [];
    const foreign: string[] = [];
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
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
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.evaluate('document.fonts.ready.then(() => true)');
    expect(fonts.length).toBeGreaterThanOrEqual(2);
    for (const font of fonts) {
      expect(new URL(font.url).origin).toBe(origin);
      expect(font.status).toBe(200);
    }
    const used = await page.evaluate(() => {
      const check = (sel: string) => {
        const el = document.querySelector(sel);
        if (el === null) return { sel, family: '', ok: false };
        const cs = getComputedStyle(el);
        const family = cs.fontFamily;
        // Only the first family: the self-hosted face. The metric-adjusted fallback is a local() face that is never "loaded".
        const first = family.split(',')[0] ?? '';
        const ok = document.fonts.check(`${cs.fontWeight} ${cs.fontSize} ${first}`, el.textContent);
        return { sel, family, ok };
      };
      return [check('h1'), check('figure p:nth-of-type(2)')];
    });
    for (const u of used) {
      expect(u.family).toMatch(/Archivo|Silkscreen/i);
      expect(u.ok, `${u.sel} (${u.family}) uses a loaded font`).toBe(true);
    }
    expect(used[0]?.family).toMatch(/Archivo/i);
    expect(used[1]?.family).toMatch(/Silkscreen/i);
    expect(foreign).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('?error=signin_failed shows the alert', async ({ page }) => {
    await page.goto('/?error=signin_failed');
    await expect(page.getByRole('alert').filter({ hasText: 'Sign-in' })).toHaveText(
      'Sign-in did not complete. Please try again.',
    );
  });

  for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'nope']) {
    test(`?error=${key} is ignored: status 200, no alert text, value not echoed`, async ({
      page,
    }) => {
      const response = await page.goto(`/?error=${key}`);
      expect(response?.status()).toBe(200);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      const alerts = page.getByRole('alert').filter({ hasText: /\S/ });
      await expect(alerts).toHaveCount(0);
      expect(await page.locator('body').innerText()).not.toContain(key);
    });
  }

  test('?error=a&error=b is ignored', async ({ page }) => {
    const response = await page.goto('/?error=a&error=b');
    expect(response?.status()).toBe(200);
    await expect(page.getByRole('alert').filter({ hasText: /\S/ })).toHaveCount(0);
  });
});
