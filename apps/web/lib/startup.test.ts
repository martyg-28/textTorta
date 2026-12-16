import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const here = import.meta.dirname;

/** Run checkStartupConfig in a child process, because a failure calls process.exit(1). */
function runStartup(env: Record<string, string>) {
  const script = `import { checkStartupConfig } from ${JSON.stringify(path.join(here, 'startup.ts'))}; checkStartupConfig(); console.log('STARTED');`;
  return spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    env: { PATH: process.env.PATH ?? '', NODE_ENV: 'production', ...env },
    encoding: 'utf8',
    cwd: path.resolve(here, '../../..'),
  });
}

const good = {
  TT_ENV: 'production',
  DATABASE_URL: 'postgres://tt_app_login:x@127.0.0.1:5432/texttorta?sslmode=verify-full',
  DATABASE_URL_SYSTEM: 'postgres://tt_system_login:x@127.0.0.1:5432/texttorta?sslmode=verify-full',
  AUTH_ISSUER: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_AbC123xyz',
  AUTH_CLIENT_ID: 'client',
  AUTH_REDIRECT_URI: 'https://app.example.com/api/auth/callback',
  SESSION_SECRET: randomBytes(48).toString('base64'),
  APP_BASE_URL: 'https://app.example.com',
};

describe('B2: startup refuses invalid configuration', () => {
  it('starts with a Cognito issuer in production', () => {
    const r = runStartup(good);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('STARTED');
  });

  it('P1-06: exits 1 in production when a database URL has no sslmode=verify-full, naming the variable only', () => {
    const r = runStartup({
      ...good,
      DATABASE_URL: 'postgres://tt_app_login:s3cret@127.0.0.1:5432/texttorta',
    });
    expect(r.status).toBe(1);
    // The log line names the variable and that it is invalid (the fixed issue vocabulary); the rule text is
    // covered by the config unit tests and never logged.
    expect(r.stderr).toContain('"issues":["DATABASE_URL: invalid"]');
    expect(r.stderr).not.toContain('s3cret');
  });

  it('P1-16: a clean environment prints every missing variable, runtime and sign-in, in one line', () => {
    const r = runStartup({});
    expect(r.status).toBe(1);
    const fatal = JSON.parse(r.stderr.trim().split('\n').pop() as string) as { issues: string[] };
    const names = fatal.issues.map((i) => i.split(':')[0]);
    expect(names).toEqual(
      expect.arrayContaining([
        'TT_ENV',
        'DATABASE_URL',
        'DATABASE_URL_SYSTEM',
        'AUTH_ISSUER',
        'AUTH_CLIENT_ID',
        'AUTH_REDIRECT_URI',
        'SESSION_SECRET',
        'APP_BASE_URL',
      ]),
    );
  });

  it('exits 1 in production with a non-Cognito issuer, naming the variable and not the value', () => {
    const issuer = 'https://accounts.evil.example/secret-path';
    const r = runStartup({ ...good, AUTH_ISSUER: issuer });
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('STARTED');
    expect(r.stderr).toContain('AUTH_ISSUER');
    expect(r.stderr).not.toContain('secret-path');
  });

  it('exits 1 for the loopback test issuer in production', () => {
    expect(runStartup({ ...good, AUTH_ISSUER: 'http://127.0.0.1:4010' }).status).toBe(1);
  });

  it('allows the same issuer outside a production build, and exits 1 on a weak session secret', () => {
    const dev = {
      ...good,
      NODE_ENV: 'development',
      TT_ENV: 'test',
      AUTH_ISSUER: 'http://127.0.0.1:4010',
      APP_BASE_URL: 'http://127.0.0.1:3000',
      AUTH_REDIRECT_URI: 'http://127.0.0.1:3000/api/auth/callback',
    };
    expect(runStartup(dev).status).toBe(0);
    const short = runStartup({ ...dev, SESSION_SECRET: 'short' });
    expect(short.status).toBe(1);
    expect(short.stderr).toContain('SESSION_SECRET');
    expect(short.stderr).not.toContain('short"');
  });

  describe('G4: the test-issuer exemption of a production build', () => {
    const testStack = {
      ...good,
      TT_ENV: 'test',
      AUTH_ISSUER: 'http://127.0.0.1:4010',
      APP_BASE_URL: 'http://127.0.0.1:3000',
      AUTH_REDIRECT_URI: 'http://127.0.0.1:3000/api/auth/callback',
    };

    it('refuses a production build with TT_ENV=test and no flag', () => {
      const r = runStartup(testStack);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('AUTH_ISSUER');
    });

    it.each(['0', 'true', 'yes', ''])('refuses the flag set to %j', (flag) => {
      expect(runStartup({ ...testStack, TT_ALLOW_TEST_ISSUER: flag }).status).toBe(1);
    });

    it('never lets TT_ENV=production use it', () => {
      const r = runStartup({ ...testStack, TT_ENV: 'production', TT_ALLOW_TEST_ISSUER: '1' });
      expect(r.status).toBe(1);
      expect(r.stdout).not.toContain('STARTED');
    });

    it('starts with TT_ENV=test and TT_ALLOW_TEST_ISSUER=1, and warns loudly on every boot', () => {
      for (let boot = 0; boot < 2; boot++) {
        const r = runStartup({ ...testStack, TT_ALLOW_TEST_ISSUER: '1' });
        expect(r.status).toBe(0);
        expect(r.stdout).toContain('STARTED');
        const warnings = r.stderr
          .split('\n')
          .filter(
            (line) => line.includes('"level":"warn"') && line.includes('TEST IDENTITY PROVIDER'),
          );
        expect(warnings, `boot ${boot}`).toHaveLength(1);
        expect(r.stderr).not.toContain(testStack.SESSION_SECRET);
      }
    });

    it('H6: prints no warning when the exemption flags are set but the issuer is a Cognito one', () => {
      const r = runStartup({ ...good, TT_ENV: 'test', TT_ALLOW_TEST_ISSUER: '1' });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('STARTED');
      expect(r.stderr).not.toContain('TEST IDENTITY PROVIDER');
    });

    it('prints no such warning for a Cognito issuer in production', () => {
      const r = runStartup(good);
      expect(r.status).toBe(0);
      expect(r.stderr).not.toContain('TEST IDENTITY PROVIDER');
    });
  });
});
