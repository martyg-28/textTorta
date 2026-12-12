import { describe, expect, it } from 'vitest';
import { loadAdminConfig } from '@texttorta/core';
import type { TenancyTestDatabase } from '@texttorta/core/testing';
import { withClient } from '../../../packages/core/test/helpers';
import { startHarness } from './harness';

const exists = (name: string): Promise<boolean> =>
  withClient(loadAdminConfig().DATABASE_URL_ADMIN, async (c) => {
    const r = await c.query('select 1 from pg_database where datname = $1', [name]);
    return r.rowCount === 1;
  });

describe('H3: a failed harness start does not leak its throwaway database', () => {
  it('drops the database when the configuration is refused after it was created', async () => {
    let created: TenancyTestDatabase | undefined;
    await expect(
      startHarness({
        env: { SESSION_SECRET: 'weak' },
        onDatabase: (t) => {
          created = t;
        },
      }),
    ).rejects.toThrow(/SESSION_SECRET/);
    expect(created).toBeDefined();
    expect(await exists((created as TenancyTestDatabase).name)).toBe(false);
  });

  it('drops it when the database pools are refused (unsafe connection)', async () => {
    let created: TenancyTestDatabase | undefined;
    await expect(
      startHarness({
        env: { DATABASE_URL: 'postgres://tt_owner:tt_owner@127.0.0.1:5432/postgres' },
        onDatabase: (t) => {
          created = t;
        },
      }),
    ).rejects.toThrow();
    expect(await exists((created as TenancyTestDatabase).name)).toBe(false);
  });
});
