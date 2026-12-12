import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, type Page } from '@playwright/test';
import pg from 'pg';
import type { TestOidcUser } from '../support/oidc-provider';

/** Where run-stack.ts wrote the connection details of the stack it started. */
export function stackInfo(): { ownerUrl: string; base: string; issuer: string } {
  const file = process.env.E2E_STACK_FILE ?? path.join(tmpdir(), 'texttorta-e2e-stack.json');
  return JSON.parse(readFileSync(file, 'utf8')) as {
    ownerUrl: string;
    base: string;
    issuer: string;
  };
}

/** Run SQL as the database owner: used only to arrange a state the UI cannot (an expired invite). */
export async function ownerSql(sql: string, values: unknown[] = []): Promise<void> {
  const client = new pg.Client({ connectionString: stackInfo().ownerUrl });
  await client.connect();
  try {
    await client.query(sql, values);
  } finally {
    await client.end();
  }
}

/** Sign in through the real redirect flow, picking `user` on the test provider's page. */
export async function signIn(page: Page, user: TestOidcUser, startAt = '/'): Promise<void> {
  await page.goto(startAt);
  await page.getByRole('link', { name: /^sign in/i }).click();
  await expect(page.getByRole('heading', { name: 'Test identity provider' })).toBeVisible();
  await page.getByRole('link', { name: user.email }).click();
}

export const BANNER = 'Live messaging is disabled';
