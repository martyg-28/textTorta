import { cp, stat, writeFile } from 'node:fs/promises';
import { logFailure } from '@texttorta/core/logging';
import path from 'node:path';
import { BUILD_STAMP, sourceFingerprint } from '../../../scripts/source-fingerprint';

/**
 * `output: 'standalone'` leaves static files and `public/` out of the standalone directory; the server
 * serves them only if they sit next to it. Run after `next build`.
 */
const web = path.resolve(__dirname, '..');
const target = path.join(web, '.next/standalone/apps/web');

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  await cp(path.join(web, '.next/static'), path.join(target, '.next/static'), { recursive: true });
  if (await exists(path.join(web, 'public'))) {
    await cp(path.join(web, 'public'), path.join(target, 'public'), { recursive: true });
  }
  // Record what this build was made from, so `npm run e2e` can refuse a stale one.
  const repoRoot = path.resolve(web, '../..');
  await writeFile(
    path.join(repoRoot, BUILD_STAMP),
    `${JSON.stringify({ sourceFingerprint: await sourceFingerprint(repoRoot), builtAt: new Date().toISOString() })}\n`,
  );
}

main().catch((error: unknown) => {
  logFailure('copying standalone assets failed', error);
  process.exit(1);
});
