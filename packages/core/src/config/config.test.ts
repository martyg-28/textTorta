import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  databaseUserOf,
  loadAdminConfig,
  loadOwnerConfig,
  loadProvisionConfig,
  loadRuntimeConfig,
} from './index';

const valid = {
  TT_ENV: 'test',
  DATABASE_URL: 'postgres://tt_app_login:p@localhost:5432/db',
  DATABASE_URL_SYSTEM: 'postgres://tt_system_login:p@localhost:5432/db',
};

describe('config', () => {
  it('parses a valid environment and applies the LOG_LEVEL default', () => {
    expect(loadRuntimeConfig(valid)).toEqual({ ...valid, LOG_LEVEL: 'info' });
  });

  it('accepts each TT_ENV value', () => {
    for (const TT_ENV of ['development', 'test', 'production']) {
      expect(loadRuntimeConfig({ ...valid, TT_ENV }).TT_ENV).toBe(TT_ENV);
    }
  });

  it('fails fast listing every missing variable by name', () => {
    let error: unknown;
    try {
      loadRuntimeConfig({});
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const message = (error as ConfigError).message;
    expect(message).toContain('TT_ENV: missing');
    expect(message).toContain('DATABASE_URL: missing');
  });

  it('has no default for the database URL secret', () => {
    expect(() => loadRuntimeConfig({ TT_ENV: 'test' })).toThrow(/DATABASE_URL: missing/);
  });

  it('treats an empty string as missing', () => {
    expect(() => loadRuntimeConfig({ ...valid, DATABASE_URL: '' })).toThrow(
      /DATABASE_URL: missing/,
    );
  });

  it('rejects an invalid TT_ENV and an invalid URL without echoing the value', () => {
    let message = '';
    try {
      loadRuntimeConfig({ TT_ENV: 'staging', DATABASE_URL: 'mysql://secret-value' });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/TT_ENV: invalid/);
    expect(message).toMatch(/DATABASE_URL: invalid/);
    expect(message).not.toContain('secret-value');
    expect(message).not.toContain('staging');
  });

  it('requires DATABASE_URL_OWNER for the owner config', () => {
    expect(() => loadOwnerConfig({})).toThrow(/DATABASE_URL_OWNER: missing/);
    expect(loadOwnerConfig({ DATABASE_URL_OWNER: 'postgres://o:p@h/db' })).toEqual({
      DATABASE_URL_OWNER: 'postgres://o:p@h/db',
    });
  });
});

describe('config database URL shape', () => {
  const base = { TT_ENV: 'test' };

  it('rejects a DATABASE_URL with no host', () => {
    expect(() => loadRuntimeConfig({ ...base, DATABASE_URL: 'postgres:///db' })).toThrow(
      /DATABASE_URL: invalid/,
    );
  });

  it('rejects a DATABASE_URL with no database name', () => {
    for (const url of ['postgres://u:p@localhost:5432', 'postgres://u:p@localhost:5432/']) {
      expect(() => loadRuntimeConfig({ ...base, DATABASE_URL: url })).toThrow(
        /DATABASE_URL: invalid/,
      );
    }
  });

  it('rejects an unparseable DATABASE_URL', () => {
    expect(() => loadRuntimeConfig({ ...base, DATABASE_URL: 'postgres://' })).toThrow(
      /DATABASE_URL: invalid/,
    );
  });
});

describe('admin config', () => {
  it('requires DATABASE_URL_ADMIN, separate from DATABASE_URL_OWNER', () => {
    expect(() => loadAdminConfig({ DATABASE_URL_OWNER: 'postgres://o:p@h/db' })).toThrow(
      /DATABASE_URL_ADMIN: missing/,
    );
    expect(loadAdminConfig({ DATABASE_URL_ADMIN: 'postgres://a:p@h/postgres' })).toEqual({
      DATABASE_URL_ADMIN: 'postgres://a:p@h/postgres',
    });
  });

  it('requires DATABASE_URL_SYSTEM', () => {
    expect(() => loadRuntimeConfig({ TT_ENV: 'test', DATABASE_URL: valid.DATABASE_URL })).toThrow(
      /DATABASE_URL_SYSTEM: missing/,
    );
  });

  describe('production database users', () => {
    const prod = { ...valid, TT_ENV: 'production' };

    it('accepts non-owner runtime logins', () => {
      expect(loadRuntimeConfig(prod).TT_ENV).toBe('production');
    });

    it.each(['tt_owner', 'postgres', 'TT_OWNER', 'Postgres'])(
      'rejects a runtime URL whose user is %s',
      (user) => {
        const url = `postgres://${user}:p@localhost:5432/db`;
        expect(() => loadRuntimeConfig({ ...prod, DATABASE_URL: url })).toThrow(
          /DATABASE_URL: invalid/,
        );
        expect(() => loadRuntimeConfig({ ...prod, DATABASE_URL_SYSTEM: url })).toThrow(
          /DATABASE_URL_SYSTEM: invalid/,
        );
      },
    );

    it('rejects a percent-encoded forbidden user without echoing the URL', () => {
      let message = '';
      try {
        loadRuntimeConfig({ ...prod, DATABASE_URL: 'postgres://tt%5Fowner:hunter2@h:5432/db' });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(/DATABASE_URL: invalid/);
      expect(message).not.toContain('hunter2');
    });

    it('allows the owner user outside production (local development)', () => {
      const url = 'postgres://tt_owner:p@localhost:5432/db';
      expect(loadRuntimeConfig({ ...valid, DATABASE_URL: url }).DATABASE_URL).toBe(url);
    });
  });

  it('decodes the user of a database URL', () => {
    expect(databaseUserOf('postgres://a%2Fb:p@h/db')).toBe('a/b');
    expect(databaseUserOf('not a url')).toBe('');
  });

  it('requires all three URLs to provision logins', () => {
    expect(() => loadProvisionConfig({})).toThrow(/DATABASE_URL_ADMIN: missing/);
    expect(() => loadProvisionConfig({})).toThrow(/DATABASE_URL_SYSTEM: missing/);
  });
});
