import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError } from '@texttorta/core';
import { closeApp, getApp, installApp, loadWebConfig, type App } from './app';

afterEach(async () => {
  vi.unstubAllEnvs();
  await closeApp();
});

describe('app singleton', () => {
  it('loadWebConfig names every bad variable and never echoes a value', () => {
    let error: unknown;
    try {
      loadWebConfig({ SESSION_SECRET: 'super-secret-value-12345' });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const issues = (error as ConfigError).issues.join('\n');
    expect(issues).toContain('DATABASE_URL');
    expect(issues).toContain('TT_ENV');
    expect(JSON.stringify(error)).not.toContain('super-secret-value-12345');
    expect(String((error as Error).message)).not.toContain('super-secret-value-12345');
  });

  it('P1-16 / P2-006: reports every missing runtime AND sign-in variable in one pass, TT_ENV once', () => {
    let issues: readonly string[] = [];
    try {
      loadWebConfig({});
    } catch (e) {
      issues = (e as ConfigError).issues;
    }
    const names = issues.map((i) => i.split(':')[0]);
    for (const name of [
      'TT_ENV',
      'DATABASE_URL',
      'DATABASE_URL_SYSTEM',
      'AUTH_ISSUER',
      'AUTH_CLIENT_ID',
      'AUTH_REDIRECT_URI',
      'SESSION_SECRET',
      'APP_BASE_URL',
    ]) {
      expect(names, name).toContain(name);
    }
    expect(names.filter((n) => n === 'TT_ENV')).toHaveLength(1);
    expect(issues.every((i) => i.endsWith(': missing'))).toBe(true);
  });

  it('a bad runtime variable and a bad sign-in variable are listed together', () => {
    const env = {
      TT_ENV: 'development',
      DATABASE_URL: 'not a url',
      DATABASE_URL_SYSTEM: 'postgres://u:p@localhost/db',
      AUTH_ISSUER: 'ftp://nope',
      AUTH_CLIENT_ID: 'c',
      AUTH_REDIRECT_URI: 'http://127.0.0.1:3000/api/auth/callback',
      SESSION_SECRET: 'weak-s3cr3t-val',
      APP_BASE_URL: 'http://127.0.0.1:3000',
    };
    let issues: readonly string[] = [];
    try {
      loadWebConfig(env);
    } catch (e) {
      issues = (e as ConfigError).issues;
    }
    const joined = issues.join('\n');
    expect(joined).toContain('DATABASE_URL: invalid');
    expect(joined).toContain('AUTH_ISSUER: invalid');
    expect(joined).toContain('SESSION_SECRET: invalid');
    expect(joined).not.toContain('weak-s3cr3t-val');
  });

  it('a failed creation is not cached: the next call tries again (and fails again, not with a stale promise)', async () => {
    vi.stubEnv('DATABASE_URL', '');
    const first = getApp();
    await expect(first).rejects.toBeInstanceOf(ConfigError);
    await Promise.resolve();
    const second = getApp();
    expect(second).not.toBe(first);
    await expect(second).rejects.toBeInstanceOf(ConfigError);
  });

  it('installApp makes getApp return that app for every caller; closeApp closes its pools once and forgets it', async () => {
    let closed = 0;
    const fake = { db: { close: async () => void closed++ } } as unknown as App;
    installApp(fake);
    expect(await getApp()).toBe(fake);
    expect(await getApp()).toBe(fake);
    await closeApp();
    await closeApp();
    expect(closed).toBe(1);
  });
});
