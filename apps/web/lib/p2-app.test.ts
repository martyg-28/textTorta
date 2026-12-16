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
