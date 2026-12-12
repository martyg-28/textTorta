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
  DATABASE_URL: 'postgres://tt_app_login:x@127.0.0.1:5432/texttorta',
  DATABASE_URL_SYSTEM: 'postgres://tt_system_login:x@127.0.0.1:5432/texttorta',
  AUTH_ISSUER: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_AbC123xyz',
  AUTH_CLIENT_ID: 'client',
  AUTH_REDIRECT_URI: 'https://app.example.com/api/auth/callback',
  SESSION_SECRET: 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6',
  APP_BASE_URL: 'https://app.example.com',
};

describe('B2: startup refuses invalid configuration', () => {
  it('starts with a Cognito issuer in production', () => {
    const r = runStartup(good);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('STARTED');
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

  it('allows the same issuer when not production, and exits 1 on a short session secret', () => {
    const dev = {
      ...good,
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
});
