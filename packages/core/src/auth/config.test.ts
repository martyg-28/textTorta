import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { configIssueCodes } from '../logger/fields';
import { ConfigError } from '../config';
import {
  isCognitoIssuer,
  isLoopbackHost,
  loadAuthConfig,
  parseCognitoIssuer,
  sessionSecretProblem,
  verificationSecrets,
} from './config';

/** 32 distinct bytes, base64url: 43 characters. */
const SECRET = Buffer.from(Array.from({ length: 32 }, (_, i) => i * 7 + 3)).toString('base64url');
const OTHER_SECRET = Buffer.from(Array.from({ length: 32 }, (_, i) => i * 5 + 9)).toString(
  'base64url',
);
const COGNITO = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_AbC123xyz';

const dev = {
  TT_ENV: 'development',
  AUTH_ISSUER: 'http://127.0.0.1:4010',
  AUTH_CLIENT_ID: 'client',
  AUTH_REDIRECT_URI: 'http://127.0.0.1:3000/api/auth/callback',
  SESSION_SECRET: SECRET,
  APP_BASE_URL: 'http://127.0.0.1:3000',
};

const prod = {
  TT_ENV: 'production',
  AUTH_ISSUER: COGNITO,
  AUTH_CLIENT_ID: 'client',
  AUTH_REDIRECT_URI: 'https://app.example.com/api/auth/callback',
  SESSION_SECRET: SECRET,
  APP_BASE_URL: 'https://app.example.com',
};

const issuesOf = (env: Record<string, string | undefined>): readonly string[] => {
  try {
    loadAuthConfig(env);
  } catch (e) {
    if (e instanceof ConfigError) return e.issues;
    throw e;
  }
  return [];
};

describe('production issuer rule', () => {
  it('accepts a Cognito user pool issuer in production', () => {
    const c = loadAuthConfig(prod);
    expect(c.issuer).toBe(COGNITO);
    expect(c.secureCookies).toBe(true);
  });

  it.each([
    ['a non-Cognito https issuer', 'https://accounts.example.com'],
    ['the test issuer on loopback', 'http://127.0.0.1:4010'],
    ['http for a Cognito host', 'http://cognito-idp.us-east-1.amazonaws.com/us-east-1_AbC123xyz'],
    [
      'a look-alike host',
      'https://cognito-idp.us-east-1.amazonaws.com.evil.example/us-east-1_AbC123',
    ],
    [
      'userinfo that hides another host',
      'https://cognito-idp.us-east-1.amazonaws.com@evil.example/us-east-1_AbC',
    ],
    ['a prefix host', 'https://evilcognito-idp.us-east-1.amazonaws.com/us-east-1_AbC123'],
    ['a trailing path', `${COGNITO}/extra`],
    ['a trailing slash', `${COGNITO}/`],
    ['a query string', `${COGNITO}?x=1`],
    [
      'a pool id from another region',
      'https://cognito-idp.us-east-1.amazonaws.com/eu-west-1_AbC123',
    ],
    ['a port', 'https://cognito-idp.us-east-1.amazonaws.com:8443/us-east-1_AbC123'],
    ['no pool id', 'https://cognito-idp.us-east-1.amazonaws.com'],
    ['upper-case host', 'https://COGNITO-IDP.us-east-1.amazonaws.com/us-east-1_AbC123'],
  ])('refuses to start in production with %s', (_, issuer) => {
    expect(issuesOf({ ...prod, AUTH_ISSUER: issuer }).join('\n')).toMatch(/AUTH_ISSUER/);
    expect(() => loadAuthConfig({ ...prod, AUTH_ISSUER: issuer })).toThrow(ConfigError);
  });

  it('allows the same non-Cognito issuer outside production', () => {
    for (const TT_ENV of ['development', 'test']) {
      expect(loadAuthConfig({ ...dev, TT_ENV }).issuer).toBe('http://127.0.0.1:4010');
    }
    expect(loadAuthConfig({ ...dev, AUTH_ISSUER: 'https://accounts.example.com' }).issuer).toBe(
      'https://accounts.example.com',
    );
  });

  it('refuses plain-http, non-loopback issuers even outside production', () => {
    expect(issuesOf({ ...dev, AUTH_ISSUER: 'http://idp.example.com' }).join()).toMatch(
      /AUTH_ISSUER.*https/,
    );
  });

  it('requires https for APP_BASE_URL in production', () => {
    const env = {
      ...prod,
      APP_BASE_URL: 'http://localhost:3000',
      AUTH_REDIRECT_URI: 'http://localhost:3000/api/auth/callback',
    };
    expect(issuesOf(env).join()).toMatch(/APP_BASE_URL.*https/);
  });

  it('G8: the region comes from the issuer alone; AWS_REGION and a pool id are not configuration', () => {
    const c = loadAuthConfig({
      ...prod,
      AWS_REGION: 'eu-west-1',
      COGNITO_USER_POOL_ID: 'eu-west-1_Other',
    });
    expect(c).not.toHaveProperty('identityProvider');
    expect(JSON.stringify(c)).not.toMatch(/eu-west-1|Other/);
    expect(parseCognitoIssuer(c.issuer)?.region).toBe('us-east-1');
  });

  it('parses a Cognito issuer into region and pool id', () => {
    expect(parseCognitoIssuer(COGNITO)).toEqual({
      region: 'us-east-1',
      userPoolId: 'us-east-1_AbC123xyz',
    });
    expect(isCognitoIssuer('https://example.com')).toBe(false);
  });
});

describe('production issuer rule: Auth0 and a named custom domain', () => {
  const issuerCodes = (env: Record<string, string | undefined>) => configIssueCodes(issuesOf(env));

  it.each([
    'https://tenant.auth0.com/',
    'https://my-agency.us.auth0.com/',
    'https://my-agency.eu.auth0.com/',
    'https://dev-x1.au.auth0.com/',
  ])('accepts %s, kept exactly as written', (issuer) => {
    const c = loadAuthConfig({ ...prod, AUTH_ISSUER: issuer });
    expect(c.issuer).toBe(issuer);
    expect(c.strict).toBe(true);
    expect(c.testIssuerAllowed).toBe(false);
  });

  it.each([
    ['no trailing slash', 'https://tenant.auth0.com', 'issuer_form'],
    ['a path', 'https://tenant.auth0.com/x/', 'issuer_form'],
    ['a port', 'https://tenant.auth0.com:8443/', 'issuer_form'],
    ['a query', 'https://tenant.auth0.com/?a=1', 'issuer_form'],
    ['userinfo', 'https://user@tenant.auth0.com/', 'issuer_form'],
    ['the bare domain', 'https://auth0.com/', 'issuer_not_allowed'],
    ['a look-alike suffix', 'https://tenant.auth0.com.evil.example/', 'issuer_not_allowed'],
    ['a look-alike prefix', 'https://evilauth0.com/', 'issuer_not_allowed'],
    ['a host in userinfo', 'https://tenant.auth0.com@evil.example/', 'issuer_not_allowed'],
    ['loopback over https', 'https://127.0.0.1/', 'loopback_issuer'],
    ['localhost', 'https://localhost:4010', 'loopback_issuer'],
    ['the test issuer', 'http://127.0.0.1:4010', 'loopback_issuer'],
    ['plain http', 'http://tenant.auth0.com/', 'https_required'],
  ])('refuses %s with one code', (_, issuer, rule) => {
    expect(issuerCodes({ ...prod, AUTH_ISSUER: issuer })).toEqual([
      `AUTH_ISSUER: invalid (${rule})`,
    ]);
  });

  it('a missing issuer is reported as missing', () => {
    expect(issuerCodes({ ...prod, AUTH_ISSUER: undefined })).toEqual(['AUTH_ISSUER: missing']);
  });

  it.each(['https://login.example.com/', 'https://login.example.com'])(
    'accepts %s only when the host is named',
    (issuer) => {
      expect(issuerCodes({ ...prod, AUTH_ISSUER: issuer })).toEqual([
        'AUTH_ISSUER: invalid (issuer_not_allowed)',
      ]);
      const env = { ...prod, AUTH_ISSUER: issuer, AUTH_ISSUER_CUSTOM_DOMAIN: 'login.example.com' };
      expect(loadAuthConfig(env).issuer).toBe(issuer);
    },
  );

  it.each([
    'https://other.example.com/',
    'https://login.example.com.evil.example/',
    'https://sub.login.example.com/',
    'https://login.example.com:8443/',
    'https://LOGIN.example.com/',
    'https://login.example.com/?x=1',
  ])('the named domain does not allow %s', (issuer) => {
    const env = { ...prod, AUTH_ISSUER: issuer, AUTH_ISSUER_CUSTOM_DOMAIN: 'login.example.com' };
    expect(() => loadAuthConfig(env)).toThrow(ConfigError);
  });

  it.each(['127.0.0.1', 'localhost', 'idp.localhost', '10.0.0.5', '*.example.com', 'a.com/b'])(
    'refuses %s as the custom domain',
    (domain) => {
      const env = { ...prod, AUTH_ISSUER: `https://${domain}/`, AUTH_ISSUER_CUSTOM_DOMAIN: domain };
      expect(() => loadAuthConfig(env)).toThrow(ConfigError);
    },
  );
});

const TEST_ISSUER = 'http://127.0.0.1:4010';
const testStack = {
  ...dev,
  NODE_ENV: 'production',
  TT_ENV: 'test',
  TT_ALLOW_TEST_ISSUER: '1',
};

describe('G4: the production issuer rule does not depend on TT_ENV alone', () => {
  it('a production build with TT_ENV=test and TT_ALLOW_TEST_ISSUER=1 may use the test issuer, and says so', () => {
    const c = loadAuthConfig(testStack);
    expect(c.issuer).toBe(TEST_ISSUER);
    expect(c.testIssuerAllowed).toBe(true);
    expect(c.strict).toBe(false);
    // The e2e stack serves http://127.0.0.1, so its cookies cannot be Secure.
    expect(c.secureCookies).toBe(false);
  });

  it.each([
    ['TT_ENV=test without the flag', { ...testStack, TT_ALLOW_TEST_ISSUER: undefined }],
    ['TT_ENV=test and the flag set to 0', { ...testStack, TT_ALLOW_TEST_ISSUER: '0' }],
    ['TT_ENV=test and the flag set to true', { ...testStack, TT_ALLOW_TEST_ISSUER: 'true' }],
    ['TT_ENV=test and the flag set to yes', { ...testStack, TT_ALLOW_TEST_ISSUER: 'yes' }],
    ['TT_ENV=test and the flag set to " 1"', { ...testStack, TT_ALLOW_TEST_ISSUER: ' 1' }],
    ['TT_ENV=development and the flag', { ...testStack, TT_ENV: 'development' }],
    [
      'TT_ENV=development without the flag',
      { ...testStack, TT_ENV: 'development', TT_ALLOW_TEST_ISSUER: undefined },
    ],
    ['TT_ENV=production and the flag (never allowed)', { ...testStack, TT_ENV: 'production' }],
    [
      'TT_ENV=production without the flag',
      { ...testStack, TT_ENV: 'production', TT_ALLOW_TEST_ISSUER: undefined },
    ],
  ])('a production build refuses the test issuer with %s', (_, env) => {
    expect(issuesOf(env).join('\n')).toMatch(/AUTH_ISSUER/);
    expect(() => loadAuthConfig(env)).toThrow(ConfigError);
  });

  it.each([
    ['TT_ENV=production, NODE_ENV not production, no flag', { ...dev, TT_ENV: 'production' }],
    [
      'TT_ENV=production, NODE_ENV=development, flag set',
      { ...dev, TT_ENV: 'production', NODE_ENV: 'development', TT_ALLOW_TEST_ISSUER: '1' },
    ],
    [
      'TT_ENV=production, NODE_ENV=test, flag set',
      { ...dev, TT_ENV: 'production', NODE_ENV: 'test', TT_ALLOW_TEST_ISSUER: '1' },
    ],
  ])('TT_ENV=production alone refuses the test issuer: %s', (_, env) => {
    expect(issuesOf(env).join('\n')).toMatch(/AUTH_ISSUER/);
  });

  it('a production build without TT_ENV=test also holds http loopback bases to https', () => {
    const env = { ...testStack, TT_ALLOW_TEST_ISSUER: undefined, AUTH_ISSUER: COGNITO };
    expect(issuesOf(env).join()).toMatch(/APP_BASE_URL.*https/);
  });

  it('outside a production build the flag changes nothing', () => {
    for (const NODE_ENV of [undefined, 'development', 'test']) {
      const c = loadAuthConfig({ ...dev, TT_ENV: 'test', NODE_ENV, TT_ALLOW_TEST_ISSUER: '1' });
      expect(c.issuer).toBe(TEST_ISSUER);
      expect(c.testIssuerAllowed).toBe(false);
    }
  });

  it('a Cognito issuer is fine in every combination, and only the exemption is reported', () => {
    const prodEnv = { ...prod, NODE_ENV: 'production' };
    expect(loadAuthConfig(prodEnv).testIssuerAllowed).toBe(false);
    expect(loadAuthConfig({ ...prodEnv, TT_ALLOW_TEST_ISSUER: '1' }).testIssuerAllowed).toBe(false);
    // P1-05: the exemption is for a loopback test issuer only, so a Cognito issuer is never "exempted".
    expect(
      loadAuthConfig({ ...prodEnv, TT_ENV: 'test', TT_ALLOW_TEST_ISSUER: '1' }).testIssuerAllowed,
    ).toBe(false);
  });

  describe('P1-05 / SEC-05: the exemption needs a loopback issuer host', () => {
    const withIssuer = (AUTH_ISSUER: string): Record<string, string | undefined> => ({
      ...testStack,
      AUTH_ISSUER,
    });

    it.each([
      'http://127.0.0.1:4010',
      'http://localhost:4010',
      'http://127.0.0.2:4010',
      'http://127.255.255.254:4010',
      'http://127.1:4010',
      'http://2130706433:4010',
      'http://[::1]:4010',
    ])('allows %s', (issuer) => {
      const c = loadAuthConfig(withIssuer(issuer));
      expect(c.testIssuerAllowed).toBe(true);
      expect(c.strict).toBe(false);
    });

    it.each([
      'https://accounts.example.com',
      'http://accounts.example.com:4010',
      'http://10.0.0.5:4010',
      'http://192.168.1.10:4010',
      'http://169.254.169.254',
      'http://0.0.0.0:4010',
      'http://[::]:4010',
      'http://[::ffff:127.0.0.1]:4010',
      'http://127.0.0.1.evil.example:4010',
      'http://localhost.evil.example:4010',
      'http://localhost.:4010',
      'http://foo.localhost:4010',
      'http://evil.example/@127.0.0.1',
      'http://127.0.0.1@evil.example:4010',
      'http://128.0.0.1:4010',
      'https://127.0.0.1.nip.io',
    ])('refuses to start with TT_ENV=test and the flag for %s', (issuer) => {
      const env = withIssuer(issuer);
      const issues = issuesOf(env);
      expect(issues.length).toBeGreaterThan(0);
      expect(issues.join('\n')).toMatch(/AUTH_ISSUER/);
      expect(() => loadAuthConfig(env)).toThrow(ConfigError);
    });

    it('says what is wrong without echoing the issuer', () => {
      const issues = issuesOf(withIssuer('https://accounts.secret-idp.example'));
      expect(issues.join('\n')).toContain(
        'TT_ALLOW_TEST_ISSUER: invalid (the test issuer exemption',
      );
      expect(issues.join('\n')).toContain('needs AUTH_ISSUER on a loopback host');
      expect(issues.join('\n')).not.toContain('secret-idp');
    });

    it('isLoopbackHost knows exactly localhost, 127.0.0.0/8 and ::1', () => {
      for (const host of ['localhost', '127.0.0.1', '127.9.9.9', '[::1]']) {
        expect(isLoopbackHost(host), host).toBe(true);
      }
      for (const host of [
        '',
        '::1',
        'localhost.',
        '127.0.0.256',
        '127.0.0',
        '10.0.0.1',
        'example.com',
      ]) {
        expect(isLoopbackHost(host), host).toBe(false);
      }
    });
  });

  it('keeps the production rules for a production build with TT_ENV=development', () => {
    const env = { ...dev, NODE_ENV: 'production' };
    expect(issuesOf(env).join('\n')).toMatch(/AUTH_ISSUER/);
    expect(issuesOf(env).join('\n')).toMatch(/APP_BASE_URL/);
    expect(
      loadAuthConfig({ ...prod, TT_ENV: 'development', NODE_ENV: 'production' }).secureCookies,
    ).toBe(true);
  });
});

describe('G11: SESSION_SECRET strength', () => {
  const hex32 = Buffer.from(Array.from({ length: 32 }, (_, i) => i * 3 + 1)).toString('hex');
  const accepted: [string, string][] = [
    [
      '`openssl rand -base64 48` style (64 base64 characters, generated now)',
      randomBytes(48).toString('base64'),
    ],
    [
      '`openssl rand -hex 32` style (64 hex characters, generated now)',
      randomBytes(32).toString('hex'),
    ],
    ['32 random bytes as base64url (43 characters)', SECRET],
    ['32 bytes as hex (64 characters)', hex32],
    [
      '43 characters with at least 16 distinct ones',
      'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG!?',
    ],
  ];
  it.each(accepted)('accepts %s', (_, value) => {
    expect(sessionSecretProblem(value)).toBeNull();
    expect(loadAuthConfig({ ...dev, SESSION_SECRET: value }).sessionSecret).toBe(value);
  });

  const rejected: [string, string][] = [
    ['an empty-looking short value', 'short-secret'],
    ['one repeated character, however long', 'x'.repeat(100)],
    ['one repeated byte as hex', 'ab'.repeat(40)],
    ['one repeated byte as base64', 'AAAA'.repeat(20)],
    [
      '42 characters (one short of the character rule)',
      'abcdefghijklmnopqrstuvwxyz0123456789ABCDEF'.slice(0, 42),
    ],
    ['43 characters with only 15 distinct ones', 'abcdefghijklmn!'.repeat(3).slice(0, 43)],
    [
      '20 bytes of hex (40 characters)',
      Buffer.from(Array.from({ length: 20 }, (_, i) => i + 1)).toString('hex'),
    ],
    ['32 plain characters (the old rule)', 'x1'.repeat(16)],
    ['multi-byte characters that only reach 32 bytes', 'é'.repeat(16)],
    ['H2: one character repeated with a single different one', `${'p'.repeat(63)}q`],
    ['H2: a mixed-case unit repeated six times', 'Passw0rd'.repeat(6)],
    ['H2: a ten-character unit repeated five times', 'abcdefghij'.repeat(5)],
    ['H2: a hex string that is the unit 0102 repeated', '0102'.repeat(16)],
    ['H2: a unit of 16 distinct characters repeated', 'abcdefghijklmnop'.repeat(4)],
    ['H2: a repeated unit with a partial last copy', `${'Passw0rd'.repeat(6)}Pass`],
    [
      'H2: 32+ bytes of hex with only 8 different byte values',
      Buffer.from(Array.from({ length: 40 }, (_, i) => (i * 7) % 8)).toString('hex'),
    ],
  ];
  it.each(rejected)('rejects %s, without echoing the value', (_, value) => {
    expect(sessionSecretProblem(value)).not.toBeNull();
    const issues = issuesOf({ ...dev, SESSION_SECRET: value });
    expect(issues.join()).toMatch(/SESSION_SECRET: invalid/);
    expect(issues.join()).toContain('openssl rand -base64 48');
    expect(issues.join()).not.toContain(value);
  });

  it('H2: SESSION_SECRET_PREVIOUS is held to the same entropy rules', () => {
    for (const weak of [
      'p'.repeat(63) + 'q',
      'Passw0rd'.repeat(6),
      'abcdefghij'.repeat(5),
      '0102'.repeat(16),
    ]) {
      expect(issuesOf({ ...dev, SESSION_SECRET_PREVIOUS: weak }).join()).toMatch(
        /SESSION_SECRET_PREVIOUS: invalid/,
      );
    }
    expect(
      loadAuthConfig({ ...dev, SESSION_SECRET_PREVIOUS: randomBytes(32).toString('hex') })
        .previousSessionSecret,
    ).toMatch(/^[0-9a-f]{64}$/);
  });

  it('H2: a value produced by the real openssl rand commands is accepted', () => {
    for (const args of [
      ['rand', '-base64', '48'],
      ['rand', '-hex', '32'],
    ]) {
      let out: string;
      try {
        out = execFileSync('openssl', args, { encoding: 'utf8' }).trim();
      } catch {
        return; // openssl is not installed: the randomBytes cases above cover the same shapes
      }
      expect(sessionSecretProblem(out)).toBeNull();
    }
  });

  it('accepts an optional previous secret with the same rules, and it must differ', () => {
    expect(loadAuthConfig(dev).previousSessionSecret).toBeUndefined();
    const rotated = loadAuthConfig({ ...dev, SESSION_SECRET_PREVIOUS: OTHER_SECRET });
    expect(rotated.previousSessionSecret).toBe(OTHER_SECRET);
    expect(verificationSecrets(rotated)).toEqual([SECRET, OTHER_SECRET]);
    expect(verificationSecrets(loadAuthConfig(dev))).toEqual([SECRET]);
    expect(issuesOf({ ...dev, SESSION_SECRET_PREVIOUS: 'weak' }).join()).toMatch(
      /SESSION_SECRET_PREVIOUS: invalid/,
    );
    expect(issuesOf({ ...dev, SESSION_SECRET_PREVIOUS: SECRET }).join()).toMatch(
      /SESSION_SECRET_PREVIOUS.*differ/,
    );
  });
});

describe('authentication config validation', () => {
  it('lists every missing variable by name and never echoes a value', () => {
    let error: unknown;
    try {
      loadAuthConfig({ TT_ENV: 'test' });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const text = (error as ConfigError).issues.join('\n');
    for (const name of [
      'AUTH_ISSUER',
      'AUTH_CLIENT_ID',
      'AUTH_REDIRECT_URI',
      'SESSION_SECRET',
      'APP_BASE_URL',
    ]) {
      expect(text).toContain(`${name}: missing`);
    }
    expect(text).not.toContain('AUTH_CLIENT_SECRET');
  });

  it('has no default for the session secret', () => {
    const without: Record<string, string | undefined> = { ...dev, SESSION_SECRET: undefined };
    expect(issuesOf(without).join()).toContain('SESSION_SECRET: missing');
  });

  it('D5: a whitespace-only required variable is reported as missing', () => {
    for (const blank of [' ', '   ', '\t', ' \n ']) {
      expect(issuesOf({ ...dev, AUTH_CLIENT_ID: blank }).join()).toContain(
        'AUTH_CLIENT_ID: missing',
      );
      expect(issuesOf({ ...dev, SESSION_SECRET: blank }).join()).toContain(
        'SESSION_SECRET: missing',
      );
    }
  });

  it('treats AUTH_CLIENT_SECRET as optional', () => {
    expect(loadAuthConfig(dev).clientSecret).toBeUndefined();
    expect(loadAuthConfig({ ...dev, AUTH_CLIENT_SECRET: 's3cret' }).clientSecret).toBe('s3cret');
  });

  it('requires the redirect URI to be APP_BASE_URL plus the callback path', () => {
    expect(
      issuesOf({ ...dev, AUTH_REDIRECT_URI: 'http://127.0.0.1:3000/somewhere' }).join(),
    ).toMatch(/AUTH_REDIRECT_URI/);
    expect(
      issuesOf({ ...dev, AUTH_REDIRECT_URI: 'http://127.0.0.1:3001/api/auth/callback' }).join(),
    ).toMatch(/AUTH_REDIRECT_URI/);
  });

  it('requires APP_BASE_URL to be an origin', () => {
    expect(issuesOf({ ...dev, APP_BASE_URL: 'http://127.0.0.1:3000/app' }).join()).toMatch(
      /APP_BASE_URL/,
    );
    expect(loadAuthConfig({ ...dev, APP_BASE_URL: 'http://127.0.0.1:3000/' }).appBaseUrl).toBe(
      'http://127.0.0.1:3000',
    );
  });

  it('marks cookies Secure except on http://localhost or http://127.0.0.1 outside production', () => {
    expect(loadAuthConfig(dev).secureCookies).toBe(false);
    expect(
      loadAuthConfig({
        ...dev,
        APP_BASE_URL: 'http://localhost:3000',
        AUTH_REDIRECT_URI: 'http://localhost:3000/api/auth/callback',
      }).secureCookies,
    ).toBe(false);
    expect(
      loadAuthConfig({
        ...dev,
        APP_BASE_URL: 'https://app.example.com',
        AUTH_REDIRECT_URI: 'https://app.example.com/api/auth/callback',
      }).secureCookies,
    ).toBe(true);
    expect(loadAuthConfig(prod).secureCookies).toBe(true);
  });
});

describe('G2: AUTH_LOGOUT_URL', () => {
  const LOGOUT = 'https://tt-app.auth.us-east-1.amazoncognito.com/logout';

  it('is optional: absent and empty both mean unset', () => {
    expect(loadAuthConfig(prod).logoutUrl).toBeUndefined();
    expect(loadAuthConfig({ ...prod, AUTH_LOGOUT_URL: '' }).logoutUrl).toBeUndefined();
  });

  it('accepts an https URL', () => {
    expect(loadAuthConfig({ ...prod, AUTH_LOGOUT_URL: LOGOUT }).logoutUrl).toBe(LOGOUT);
  });

  it.each([
    ['not a URL', 'logout'],
    ['http on a public host', 'http://idp.example.com/logout'],
    ['credentials', 'https://user:pw@idp.example.com/logout'],
    ['a fragment', 'https://idp.example.com/logout#x'],
    ['another scheme', 'javascript:alert(1)'],
  ])('refuses %s', (_, value) => {
    expect(issuesOf({ ...prod, AUTH_LOGOUT_URL: value })).toEqual([
      expect.stringContaining('AUTH_LOGOUT_URL'),
    ]);
  });

  it('allows loopback http outside production only', () => {
    const local = 'http://127.0.0.1:4010/logout';
    expect(loadAuthConfig({ ...dev, AUTH_LOGOUT_URL: local }).logoutUrl).toBe(local);
    expect(issuesOf({ ...prod, AUTH_LOGOUT_URL: local })).toEqual([
      expect.stringContaining('AUTH_LOGOUT_URL'),
    ]);
  });

  it('never echoes the value in the error', () => {
    expect(
      issuesOf({ ...prod, AUTH_LOGOUT_URL: 'http://secret-host.example/x' }).join(),
    ).not.toContain('secret-host');
  });
});

describe('D5: every rule has its own code in the log vocabulary', () => {
  const codes = (env: Record<string, string | undefined>) => configIssueCodes(issuesOf(env));
  const test = {
    ...prod,
    TT_ENV: 'test',
    APP_BASE_URL: 'http://127.0.0.1:3000',
    AUTH_REDIRECT_URI: 'http://127.0.0.1:3000/api/auth/callback',
  };

  it.each([
    ['issuer_not_allowed', { ...prod, AUTH_ISSUER: 'https://accounts.example.com' }, 'AUTH_ISSUER'],
    ['loopback_issuer', { ...prod, AUTH_ISSUER: 'http://127.0.0.1:4010' }, 'AUTH_ISSUER'],
    ['https_required', { ...prod, AUTH_ISSUER: 'http://tenant.eu.auth0.com/' }, 'AUTH_ISSUER'],
    ['issuer_form', { ...prod, AUTH_ISSUER: 'https://tenant.eu.auth0.com' }, 'AUTH_ISSUER'],
    [
      'domain_form',
      { ...prod, AUTH_ISSUER_CUSTOM_DOMAIN: 'https://login.example.com' },
      'AUTH_ISSUER_CUSTOM_DOMAIN',
    ],
    ['https_required', { ...test, AUTH_ISSUER: 'http://accounts.example.com' }, 'AUTH_ISSUER'],
    ['not_url', { ...prod, AUTH_ISSUER: 'nope' }, 'AUTH_ISSUER'],
    ['weak_secret', { ...prod, SESSION_SECRET: 'short' }, 'SESSION_SECRET'],
    ['must_differ', { ...prod, SESSION_SECRET_PREVIOUS: SECRET }, 'SESSION_SECRET_PREVIOUS'],
    [
      'callback_mismatch',
      { ...prod, AUTH_REDIRECT_URI: 'https://x.example/' },
      'AUTH_REDIRECT_URI',
    ],
    ['origin_only', { ...prod, APP_BASE_URL: 'https://app.example.com/path' }, 'APP_BASE_URL'],
    ['not_allowed', { ...prod, TT_ENV: 'staging' }, 'TT_ENV'],
  ])('%s', (rule, env, name) => {
    expect(codes(env)).toContain(`${name}: invalid (${rule})`);
  });

  it('loopback_only is reported for the exemption flag', () => {
    expect(
      codes({
        ...prod,
        TT_ENV: 'test',
        NODE_ENV: 'production',
        TT_ALLOW_TEST_ISSUER: '1',
        AUTH_ISSUER: 'https://accounts.example.com',
      }),
    ).toEqual([
      'TT_ALLOW_TEST_ISSUER: invalid (loopback_only)',
      'AUTH_ISSUER: invalid (issuer_not_allowed)',
    ]);
  });
});
