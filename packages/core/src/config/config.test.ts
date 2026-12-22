import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  databaseUserOf,
  loadAdminConfig,
  loadOwnerConfig,
  loadProvisionConfig,
  loadRuntimeConfig,
  runtimeUrlProblems,
  tlsProblem,
} from './index';

const valid = {
  TT_ENV: 'test',
  DATABASE_URL: 'postgres://tt_app_login:p@localhost:5432/db',
  DATABASE_URL_SYSTEM: 'postgres://tt_system_login:p@localhost:5432/db',
};

const validProduction = {
  TT_ENV: 'production',
  DATABASE_URL: 'postgres://tt_app_login:p@db.internal:5432/db?sslmode=verify-full',
  DATABASE_URL_SYSTEM: 'postgres://tt_system_login:p@db.internal:5432/db?sslmode=verify-full',
};

describe('P1-06 / SEC-08: production requires a verified TLS database connection', () => {
  it('accepts verify-full on both URLs', () => {
    expect(() => loadRuntimeConfig(validProduction)).not.toThrow();
  });

  it.each([
    ['no sslmode', ''],
    ['sslmode=disable', '?sslmode=disable'],
    ['sslmode=prefer', '?sslmode=prefer'],
    ['sslmode=require (encrypts, does not verify the server)', '?sslmode=require'],
    ['sslmode=no-verify', '?sslmode=no-verify'],
    ['an empty sslmode', '?sslmode='],
    ['upper-case key (the client library ignores it)', '?SSLMODE=verify-full'],
    ['upper-case value', '?sslmode=VERIFY-FULL'],
    ['a weak value first, a strong one after', '?sslmode=disable&sslmode=verify-full'],
    ['a strong value first, a weak one after', '?sslmode=verify-full&sslmode=disable'],
    ['the same strong value twice', '?sslmode=verify-full&sslmode=verify-full'],
    ['only sslrootcert', '?sslrootcert=%2Fetc%2Fca.pem'],
    ['verify-ca (not enough: the host name is not checked)', '?sslmode=verify-ca'],
  ])('refuses production when %s', (_label, query) => {
    for (const key of ['DATABASE_URL', 'DATABASE_URL_SYSTEM'] as const) {
      const url = `postgres://tt_app_login:s3cret@db.internal:5432/db${query}`;
      let message = '';
      try {
        loadRuntimeConfig({ ...validProduction, [key]: url });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message, key).toMatch(
        new RegExp(`${key}: invalid \\(must carry exactly one sslmode=`),
      );
      expect(message).toContain('sslmode=verify-full');
      expect(message).not.toContain('s3cret');
    }
  });

  // The URL and the client library (pg-connection-string, the parser pg connects with) must agree: these
  // all LOOK as if they carried sslmode=verify-full, but the client reads them differently or not at all.
  it.each([
    [
      'a TAB inside the parameter name, a space elsewhere',
      '?ssl\tmode=verify-full&application_name=a b',
    ],
    ['a TAB inside the parameter name', '?ssl\tmode=verify-full'],
    ['a newline inside the value', '?sslmode=verify-\nfull'],
    ['a carriage return', '?sslmode=verify-full\r'],
    ['a space inside the name', '?ssl mode=verify-full'],
    ['a trailing space', '?sslmode=verify-full '],
    ['a space in another parameter', '?sslmode=verify-full&application_name=a b'],
    ['a NUL', '?sslmode=verify-full&application_name=a\u0000b'],
    ['a DEL', '?sslmode=verify-full&application_name=a\u007fb'],
    ['a no-break space', '?sslmode=verify-full&application_name=a\u00a0b'],
    ['no-verify', '?sslmode=no-verify'],
    ['sslmode in a fragment', '#sslmode=verify-full'],
    ['a second, weaker sslmode via an encoded name', '?sslmode=verify-full&%73slmode=disable'],
  ])('refuses production when the URL has %s', (_label, query) => {
    for (const key of ['DATABASE_URL', 'DATABASE_URL_SYSTEM'] as const) {
      expect(
        () =>
          loadRuntimeConfig({
            ...validProduction,
            [key]: `postgres://tt_app_login:s3cret@db.internal:5432/db${query}`,
          }),
        key,
      ).toThrow(new RegExp(`${key}: invalid`));
    }
  });

  it('agrees with the client library: every URL tlsProblem accepts turns TLS on with verification', async () => {
    const { parse } = await import('pg-connection-string');
    const accepted = [
      'postgres://u:p@db.internal:5432/db?sslmode=verify-full',
      'postgres://u:p@db.internal:5432/db?sslmode=verify-full&application_name=tt-web&connect_timeout=5',
      'postgresql://u:p%20w@db.internal/db?sslmode=verify-full&application_name=a%20b',
    ];
    for (const url of accepted) {
      expect(tlsProblem(url), url).toBeNull();
      const ssl = parse(url).ssl as { rejectUnauthorized?: boolean } | undefined;
      expect(typeof ssl, url).toBe('object');
      expect(ssl?.rejectUnauthorized).not.toBe(false);
    }
  });

  it('applies to the owner, admin and provisioning URLs when TT_ENV=production, and only then', () => {
    const plain = 'postgres://owner:p@db.internal:5432/db';
    const good = `${plain}?sslmode=verify-full`;
    expect(() =>
      loadOwnerConfig({ TT_ENV: 'development', DATABASE_URL_OWNER: plain }),
    ).not.toThrow();
    expect(() => loadOwnerConfig({ TT_ENV: 'test', DATABASE_URL_OWNER: plain })).not.toThrow();
    expect(() => loadOwnerConfig({ TT_ENV: 'production', DATABASE_URL_OWNER: plain })).toThrow(
      /DATABASE_URL_OWNER: invalid \(must carry exactly one sslmode=verify-full/,
    );
    expect(() => loadOwnerConfig({ TT_ENV: 'production', DATABASE_URL_OWNER: good })).not.toThrow();
    expect(() => loadAdminConfig({ TT_ENV: 'production', DATABASE_URL_ADMIN: plain })).toThrow(
      /DATABASE_URL_ADMIN: invalid/,
    );
    expect(() => loadAdminConfig({ TT_ENV: 'production', DATABASE_URL_ADMIN: good })).not.toThrow();
    expect(() =>
      loadProvisionConfig({
        TT_ENV: 'production',
        DATABASE_URL_ADMIN: good,
        DATABASE_URL: good,
        DATABASE_URL_SYSTEM: `${plain}?sslmode=verify-ca`,
      }),
    ).toThrow(/DATABASE_URL_SYSTEM: invalid/);
    expect(() =>
      loadOwnerConfig({
        TT_ENV: 'production',
        DATABASE_URL_OWNER: `${plain}?ssl\tmode=verify-full&application_name=a b`,
      }),
    ).toThrow(/DATABASE_URL_OWNER: invalid/);
  });

  it('reports both URLs in one pass', () => {
    const plain = 'postgres://u:p@db.internal:5432/db';
    expect(() =>
      loadRuntimeConfig({ ...validProduction, DATABASE_URL: plain, DATABASE_URL_SYSTEM: plain }),
    ).toThrow(/DATABASE_URL: invalid[\s\S]*DATABASE_URL_SYSTEM: invalid/);
  });

  it.each(['development', 'test'])('still allows a plain URL in %s', (TT_ENV) => {
    for (const query of ['', '?sslmode=disable', '?sslmode=require']) {
      const url = `postgres://u:p@localhost:5432/db${query}`;
      expect(() =>
        loadRuntimeConfig({ TT_ENV, DATABASE_URL: url, DATABASE_URL_SYSTEM: url }),
      ).not.toThrow();
    }
  });
});

describe('config', () => {
  it('parses a valid environment and applies the LOG_LEVEL default', () => {
    expect(loadRuntimeConfig(valid)).toEqual({
      ...valid,
      LOG_LEVEL: 'info',
      DB_CONNECTION_TIMEOUT_MS: 5000,
      SEARCH_STATEMENT_TIMEOUT_MS: 2000,
      DB_POOL_MAX: 10,
      DB_POOL_MAX_SYSTEM: 10,
    });
  });

  it('F2: SEARCH_STATEMENT_TIMEOUT_MS defaults to 2 seconds, is configurable and bounded', () => {
    expect(loadRuntimeConfig(valid).SEARCH_STATEMENT_TIMEOUT_MS).toBe(2000);
    expect(
      loadRuntimeConfig({ ...valid, SEARCH_STATEMENT_TIMEOUT_MS: '750' })
        .SEARCH_STATEMENT_TIMEOUT_MS,
    ).toBe(750);
    for (const bad of ['0', '-5', '30001', '1.5', 'soon']) {
      expect(() => loadRuntimeConfig({ ...valid, SEARCH_STATEMENT_TIMEOUT_MS: bad }), bad).toThrow(
        /SEARCH_STATEMENT_TIMEOUT_MS: invalid/,
      );
    }
  });

  it('G5: DB_CONNECTION_TIMEOUT_MS defaults to 5 seconds, is configurable and bounded', () => {
    expect(loadRuntimeConfig(valid).DB_CONNECTION_TIMEOUT_MS).toBe(5000);
    expect(
      loadRuntimeConfig({ ...valid, DB_CONNECTION_TIMEOUT_MS: '2500' }).DB_CONNECTION_TIMEOUT_MS,
    ).toBe(2500);
    for (const bad of ['0', '-5', '99', '120001', '1.5', 'soon']) {
      expect(() => loadRuntimeConfig({ ...valid, DB_CONNECTION_TIMEOUT_MS: bad }), bad).toThrow(
        /DB_CONNECTION_TIMEOUT_MS: invalid/,
      );
    }
  });

  it('accepts each TT_ENV value', () => {
    for (const TT_ENV of ['development', 'test']) {
      expect(loadRuntimeConfig({ ...valid, TT_ENV }).TT_ENV).toBe(TT_ENV);
    }
    expect(loadRuntimeConfig({ ...validProduction }).TT_ENV).toBe('production');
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
    expect(loadOwnerConfig({ DATABASE_URL_OWNER: 'postgres://o:p@127.0.0.1/db' })).toEqual({
      DATABASE_URL_OWNER: 'postgres://o:p@127.0.0.1/db',
    });
  });
});

describe('ARC-02: pool sizes come from validated variables', () => {
  it('default to 10 each, are configurable and bounded to 1..200', () => {
    expect(loadRuntimeConfig(valid)).toMatchObject({ DB_POOL_MAX: 10, DB_POOL_MAX_SYSTEM: 10 });
    expect(
      loadRuntimeConfig({ ...valid, DB_POOL_MAX: '25', DB_POOL_MAX_SYSTEM: '3' }),
    ).toMatchObject({ DB_POOL_MAX: 25, DB_POOL_MAX_SYSTEM: 3 });
    for (const name of ['DB_POOL_MAX', 'DB_POOL_MAX_SYSTEM']) {
      for (const bad of ['0', '-1', '201', '1.5', 'many', '1e2x']) {
        expect(() => loadRuntimeConfig({ ...valid, [name]: bad }), `${name}=${bad}`).toThrow(
          new RegExp(`${name}: invalid`),
        );
      }
    }
  });
});

describe('D5: numeric variables are plain decimal integers, and set means set', () => {
  const numerics = ['DB_POOL_MAX', 'DB_POOL_MAX_SYSTEM', 'DB_CONNECTION_TIMEOUT_MS'];

  it.each(numerics)(
    '%s refuses empty, whitespace-only, padded, exponent, hex and signed values',
    (name) => {
      for (const bad of [
        '',
        ' ',
        '\t',
        ' 7 ',
        '7 ',
        ' 7',
        '1e1',
        '0x10',
        '+7',
        '-7',
        '7.0',
        '1_0',
      ]) {
        expect(
          () => loadRuntimeConfig({ ...valid, [name]: bad }),
          `${name}=${JSON.stringify(bad)}`,
        ).toThrow(new RegExp(`${name}: invalid`));
      }
    },
  );

  it.each(numerics)('%s unset takes the default and a plain integer is accepted', (name) => {
    expect(() => loadRuntimeConfig(valid)).not.toThrow();
    expect(loadRuntimeConfig({ ...valid, [name]: '150' })).toMatchObject({ [name]: 150 });
    expect(loadRuntimeConfig({ ...valid, [name]: '0150' })).toMatchObject({ [name]: 150 });
  });

  it('an unset variable is the default even when the key is present with undefined', () => {
    expect(loadRuntimeConfig({ ...valid, DB_POOL_MAX: undefined })).toMatchObject({
      DB_POOL_MAX: 10,
    });
  });

  it('a whitespace-only required variable is reported as missing', () => {
    expect(() => loadRuntimeConfig({ ...valid, DATABASE_URL: '   ' })).toThrow(
      /DATABASE_URL: missing/,
    );
    expect(() => loadRuntimeConfig({ ...valid, TT_ENV: '\t' })).toThrow(/TT_ENV: missing/);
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
    expect(loadAdminConfig({ DATABASE_URL_ADMIN: 'postgres://a:p@localhost/postgres' })).toEqual({
      DATABASE_URL_ADMIN: 'postgres://a:p@localhost/postgres',
    });
  });

  it('requires DATABASE_URL_SYSTEM', () => {
    expect(() => loadRuntimeConfig({ TT_ENV: 'test', DATABASE_URL: valid.DATABASE_URL })).toThrow(
      /DATABASE_URL_SYSTEM: missing/,
    );
  });

  describe('runtime URL guard (any TT_ENV)', () => {
    const ok = 'postgres://tt_app_login:p@localhost:5432/db';

    it.each(['development', 'test'])('accepts a plain URL in %s', (TT_ENV) => {
      expect(loadRuntimeConfig({ ...valid, TT_ENV }).DATABASE_URL).toBe(valid.DATABASE_URL);
    });

    it('no longer judges by user name: the database-side posture check does that', () => {
      for (const user of ['tt_owner', 'postgres', 'anything']) {
        const url = `postgres://${user}:p@localhost:5432/db?sslmode=verify-full`;
        expect(loadRuntimeConfig({ ...validProduction, DATABASE_URL: url }).DATABASE_URL).toBe(url);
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
      // F6: pg forwards every other parameter to the server as a startup setting.
      [
        '?options=-c app.agency_id=<uuid>',
        `${ok}?options=-c%20app.agency_id%3D00000000-0000-4000-8000-000000000001`,
      ],
      ['?OPTIONS= (any case)', `${ok}?OPTIONS=-c%20search_path%3Dpublic`],
      ['a percent-encoded key (%6Fptions)', `${ok}?%6Fptions=-c%20app.user_id%3Dx`],
      ['?statement_timeout=0', `${ok}?statement_timeout=0`],
      ['?client_encoding=SQL_ASCII', `${ok}?client_encoding=SQL_ASCII`],
      ['?replication=database', `${ok}?replication=database`],
      ['?fallback_application_name=x', `${ok}?fallback_application_name=x`],
      ['?ssl=true (not on the allowlist)', `${ok}?ssl=true`],
    ])('rejects a query parameter that is not allowlisted: %s', (_label, url) => {
      for (const key of ['DATABASE_URL', 'DATABASE_URL_SYSTEM'] as const) {
        for (const TT_ENV of ['development', 'production']) {
          expect(() => loadRuntimeConfig({ ...valid, TT_ENV, [key]: url })).toThrow(
            new RegExp(`${key}: invalid \\(must not use the query parameter`),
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
      expect(message).toMatch(/must not use the query parameter\(s\) user/);
      expect(message).not.toContain('hunter2');
      expect(message).not.toContain('sneaky');
    });

    it('lists every offending parameter once', () => {
      expect(runtimeUrlProblems(`${ok}?user=a&host=b&user=c`)).toEqual([
        'must not use the query parameter(s) host, user (allowed: sslmode, sslrootcert, application_name, connect_timeout)',
      ]);
      expect(runtimeUrlProblems(ok)).toEqual([]);
    });

    it('accepts exactly the allowlisted parameters', () => {
      const url = `${ok}?sslmode=require&sslrootcert=%2Fetc%2Fca.pem&application_name=tt-web&connect_timeout=5`;
      expect(runtimeUrlProblems(url)).toEqual([]);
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

describe('N6: the command line tools need TT_ENV (or TLS) for a database that is not this machine', () => {
  const remote = 'postgres://o:p@db.internal:5432/db';
  const remoteTls = `${remote}?sslmode=verify-full`;
  const message = /not this machine while TT_ENV is not set: set TT_ENV=development or TT_ENV=test/;

  it('refuses a remote host without TT_ENV, for the owner, admin and provisioning configs', () => {
    expect(() => loadOwnerConfig({ DATABASE_URL_OWNER: remote })).toThrow(message);
    expect(() => loadAdminConfig({ DATABASE_URL_ADMIN: remote })).toThrow(message);
    expect(() =>
      loadProvisionConfig({
        DATABASE_URL_ADMIN: remoteTls,
        DATABASE_URL: remote,
        DATABASE_URL_SYSTEM: remoteTls,
      }),
    ).toThrow(/DATABASE_URL: invalid \(names a database host/);
    // An unrecognised TT_ENV is no better than none.
    expect(() => loadOwnerConfig({ TT_ENV: 'staging', DATABASE_URL_OWNER: remote })).toThrow(
      message,
    );
  });

  it('accepts a remote host without TT_ENV when the URL passes the production TLS rule', () => {
    expect(() => loadOwnerConfig({ DATABASE_URL_OWNER: remoteTls })).not.toThrow();
    expect(() => loadOwnerConfig({ DATABASE_URL_OWNER: `${remote}?sslmode=require` })).toThrow(
      message,
    );
  });

  it('accepts a remote host with TT_ENV=development or test set explicitly', () => {
    for (const TT_ENV of ['development', 'test']) {
      expect(() => loadOwnerConfig({ TT_ENV, DATABASE_URL_OWNER: remote })).not.toThrow();
      expect(() => loadAdminConfig({ TT_ENV, DATABASE_URL_ADMIN: remote })).not.toThrow();
    }
  });

  it('keeps loopback hosts working without TT_ENV (the README flow and CI)', () => {
    for (const host of ['127.0.0.1', 'localhost', '127.0.0.5', '[::1]']) {
      const url = `postgres://o:p@${host}:5432/db`;
      expect(() => loadOwnerConfig({ DATABASE_URL_OWNER: url })).not.toThrow();
      expect(() => loadAdminConfig({ DATABASE_URL_ADMIN: url })).not.toThrow();
    }
    // Look-alikes are not loopback.
    expect(() =>
      loadOwnerConfig({ DATABASE_URL_OWNER: 'postgres://o:p@127.0.0.1.example.com/db' }),
    ).toThrow(message);
  });
});
