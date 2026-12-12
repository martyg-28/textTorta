import { describe, expect, it } from 'vitest';
import { ConfigError, loadAdminConfig, loadOwnerConfig, loadRuntimeConfig } from './index';

const valid = {
  TT_ENV: 'test',
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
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
});
