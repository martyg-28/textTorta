import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  databaseUserOf,
  loadAdminConfig,
  loadOwnerConfig,
  loadProvisionConfig,
  loadRuntimeConfig,
  runtimeUrlProblems,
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

  describe('runtime URL guard (any TT_ENV)', () => {
    const ok = 'postgres://tt_app_login:p@localhost:5432/db';

    it.each(['development', 'test', 'production'])('accepts a plain URL in %s', (TT_ENV) => {
      expect(loadRuntimeConfig({ ...valid, TT_ENV }).DATABASE_URL).toBe(valid.DATABASE_URL);
    });

    it('no longer judges by user name: the database-side posture check does that', () => {
      for (const user of ['tt_owner', 'postgres', 'anything']) {
        const url = `postgres://${user}:p@localhost:5432/db`;
        expect(
          loadRuntimeConfig({ ...valid, TT_ENV: 'production', DATABASE_URL: url }).DATABASE_URL,
        ).toBe(url);
      }
    });

    it.each([
      ['?user=postgres', `${ok}?user=postgres`],
      ['?USER=postgres', `${ok}?USER=postgres`],
      ['?password=x', `${ok}?password=x`],
      ['?host=elsewhere', `${ok}?host=elsewhere`],
      ['?hostaddr=10.0.0.1', `${ok}?hostaddr=10.0.0.1`],
      ['?port=5433', `${ok}?port=5433`],
      ['?dbname=other', `${ok}?dbname=other`],
      ['?sslmode=require&user=x', `${ok}?sslmode=require&user=x`],
    ])('rejects a query-parameter override: %s', (_label, url) => {
      for (const key of ['DATABASE_URL', 'DATABASE_URL_SYSTEM'] as const) {
        for (const TT_ENV of ['development', 'production']) {
          expect(() => loadRuntimeConfig({ ...valid, TT_ENV, [key]: url })).toThrow(
            new RegExp(`${key}: invalid \\(must not override`),
          );
        }
      }
    });

    it.each([
      ['no user at all', 'postgres://localhost:5432/db'],
      ['a password but no user', 'postgres://:secret@localhost:5432/db'],
      [
        'an empty percent-encoded user',
        'postgres://%20%20@localhost:5432/db'.replace('%20%20', ''),
      ],
    ])('rejects an empty user name: %s', (_label, url) => {
      for (const key of ['DATABASE_URL', 'DATABASE_URL_SYSTEM'] as const) {
        expect(() => loadRuntimeConfig({ ...valid, [key]: url })).toThrow(
          new RegExp(`${key}: invalid \\(must name a database user`),
        );
      }
    });

    it('does not echo the URL, the password or the overridden value', () => {
      let message = '';
      try {
        loadRuntimeConfig({
          ...valid,
          DATABASE_URL: `${ok.replace(':p@', ':hunter2@')}?user=sneaky`,
        });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(/must not override user/);
      expect(message).not.toContain('hunter2');
      expect(message).not.toContain('sneaky');
    });

    it('lists every offending parameter once', () => {
      expect(runtimeUrlProblems(`${ok}?user=a&host=b&user=c`)).toEqual([
        'must not override host, user through query parameters',
      ]);
      expect(runtimeUrlProblems(ok)).toEqual([]);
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
