import { cp, stat } from 'node:fs/promises';
import path from 'node:path';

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
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exit(1);
});
