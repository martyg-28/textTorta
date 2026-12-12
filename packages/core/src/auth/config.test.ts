import { describe, expect, it } from 'vitest';
import { ConfigError } from '../config';
import { isCognitoIssuer, loadAuthConfig, parseCognitoIssuer } from './config';

const SECRET = 'x'.repeat(32);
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
    expect(c.identityProvider).toEqual({ kind: 'none' });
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

  it('checks COGNITO_USER_POOL_ID against the issuer in production', () => {
    expect(issuesOf({ ...prod, COGNITO_USER_POOL_ID: 'us-east-1_Other' }).join()).toMatch(
      /COGNITO_USER_POOL_ID/,
    );
    const c = loadAuthConfig({ ...prod, COGNITO_USER_POOL_ID: 'us-east-1_AbC123xyz' });
    expect(c.identityProvider).toEqual({
      kind: 'cognito',
      userPoolId: 'us-east-1_AbC123xyz',
      region: 'us-east-1',
    });
  });

  it('parses a Cognito issuer into region and pool id', () => {
    expect(parseCognitoIssuer(COGNITO)).toEqual({
      region: 'us-east-1',
      userPoolId: 'us-east-1_AbC123xyz',
    });
    expect(isCognitoIssuer('https://example.com')).toBe(false);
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

  it('has no default for the session secret and requires 32 bytes', () => {
    const without: Record<string, string | undefined> = { ...dev, SESSION_SECRET: undefined };
    expect(issuesOf(without).join()).toContain('SESSION_SECRET: missing');
    const short = issuesOf({ ...dev, SESSION_SECRET: 'short-secret' });
    expect(short.join()).toMatch(/SESSION_SECRET.*32 bytes/);
    expect(short.join()).not.toContain('short-secret');
    expect(loadAuthConfig({ ...dev, SESSION_SECRET: 'é'.repeat(16) }).sessionSecret).toHaveLength(
      16,
    );
    expect(issuesOf({ ...dev, SESSION_SECRET: 'x'.repeat(31) }).join()).toMatch(/SESSION_SECRET/);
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

  it('selects the none identity provider without a pool and cognito with one', () => {
    expect(loadAuthConfig(dev).identityProvider).toEqual({ kind: 'none' });
    expect(
      loadAuthConfig({ ...dev, COGNITO_USER_POOL_ID: 'eu-west-2_Pool1', AWS_REGION: 'eu-west-2' })
        .identityProvider,
    ).toEqual({ kind: 'cognito', userPoolId: 'eu-west-2_Pool1', region: 'eu-west-2' });
    expect(issuesOf({ ...dev, COGNITO_USER_POOL_ID: 'nonsense' }).join()).toMatch(
      /COGNITO_USER_POOL_ID/,
    );
  });
});
