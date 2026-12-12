import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * H3. The roles tt_app and tt_system and the two shared test logins are cluster-wide: every integration test
 * file, running in parallel, connects as them, and the pool posture check refuses a login that is a member of
 * anything but its group. A test that grants or revokes role membership on them, or alters them, makes other
 * files fail at random. A test that needs an unusual role setup must create its own uniquely named group and
 * login roles (createDatabase takes `groupRoles`, provisionLogins takes any `group`) and drop them afterwards.
 */
const root = path.resolve(import.meta.dirname, '..');
const SHARED = ['tt_app', 'tt_system', 'tt_app_test_login', 'tt_system_test_login'];
const SHARED_RE = new RegExp(`(?<![\\w$])"?(?:${SHARED.join('|')})"?(?![\\w])`);
const SCANNED = ['packages/core/test', 'packages/core/src', 'apps/web/test', 'apps/web/lib', 'e2e'];
const THIS_FILE = path.join('e2e', 'shared-roles.test.ts');

/** The statements in `text` that change a shared role or role membership of one. */
export function sharedRoleChanges(text: string): string[] {
  const found: string[] = [];
  // A role grant is `grant <role> to <role>`: no ON clause, so `grant select on t to tt_app` (an object
  // privilege inside a throwaway database) does not match.
  for (const m of text.matchAll(
    /\b(?:grant|revoke)\s+("[^"]+"|[\w$"{}.]+)\s+(?:to|from)\s+([^;`'\n]*)/gi,
  )) {
    if (SHARED_RE.test(m[1] ?? '') || SHARED_RE.test(m[2] ?? '')) found.push(m[0].trim());
  }
  for (const m of text.matchAll(
    /\b(?:alter|drop|create)\s+role\s+(?:if\s+(?:not\s+)?exists\s+)?([^\s;`'(]+)/gi,
  )) {
    if (SHARED_RE.test(m[1] ?? '')) found.push(m[0].trim());
  }
  return found;
}

async function* files(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!['node_modules', '.next', 'dist'].includes(entry.name)) yield* files(full);
    } else if (
      /\.(test|spec)\.ts$/.test(entry.name) ||
      /test[\\/](helpers|harness)\.ts$/.test(full)
    ) {
      yield full;
    }
  }
}

describe('H3: no test alters the shared cluster-wide roles or test logins', () => {
  it('the detector flags role changes and ignores object privileges', () => {
    for (const sql of [
      'grant "${top}" to tt_app',
      'revoke "${top}" from tt_app',
      'grant tt_system to "${name}"',
      'grant tt_app to "${adminRole}" with admin option',
      'GRANT "x" TO "tt_app_test_login"',
      "alter role tt_app_test_login password 'x'",
      'ALTER ROLE "tt_system" SET search_path = x',
      'drop role if exists tt_app',
      'create role tt_system nologin',
    ]) {
      expect(sharedRoleChanges(sql), sql).not.toEqual([]);
    }
    for (const sql of [
      'grant select on agencies to tt_app',
      'grant insert, update, delete on agencies, memberships to tt_app',
      'grant usage on sequence s to tt_system',
      'grant "${APP_GROUP}" to "${login}"',
      'create role "${name}" nologin',
      'revoke all on function f() from public',
    ]) {
      expect(sharedRoleChanges(sql), sql).toEqual([]);
    }
  });

  it('no test or test helper file changes them', async () => {
    const offenders: string[] = [];
    for (const dir of SCANNED) {
      for await (const file of files(path.join(root, dir))) {
        const rel = path.relative(root, file);
        if (rel === THIS_FILE) continue;
        for (const change of sharedRoleChanges(await readFile(file, 'utf8'))) {
          offenders.push(`${rel}: ${change}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
