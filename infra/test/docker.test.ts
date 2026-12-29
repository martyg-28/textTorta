import { loadRuntimeConfig, tlsProblem } from '@texttorta/core';
import { describe, expect, it } from 'vitest';
import { composeDatabaseUrls } from '../docker/db-env.mjs';
import { scramSha256Verifier } from '../docker/scram';

const parts = () => ({
  TT_ENV: 'production',
  DB_HOST: 'db.example.internal',
  DB_PORT: '5432',
  DB_NAME: 'texttorta',
  DB_APP_USER: 'tt_app_login',
  DB_APP_PASSWORD: 'p@ss/word:?#',
  DB_SYSTEM_USER: 'tt_system_login',
  DB_SYSTEM_PASSWORD: 'other',
});

describe('database URLs in the containers', () => {
  it('are accepted by the production configuration rules and verify the server', () => {
    const env = composeDatabaseUrls({ ...parts(), DB_CA_PATH: '/app/rds-ca.pem' });
    const config = loadRuntimeConfig(env);
    expect(tlsProblem(config.DATABASE_URL)).toBeNull();
    const url = new URL(config.DATABASE_URL);
    expect(url.searchParams.get('sslmode')).toBe('verify-full');
    expect(url.searchParams.get('sslrootcert')).toBe('/app/rds-ca.pem');
    expect(decodeURIComponent(url.password)).toBe('p@ss/word:?#');
  });

  it('without DB_CA_PATH name no root file, so the bundled roots verify the server', () => {
    const env = composeDatabaseUrls(parts());
    const url = new URL(loadRuntimeConfig(env).DATABASE_URL);
    expect(tlsProblem(url.toString())).toBeNull();
    expect(url.searchParams.get('sslmode')).toBe('verify-full');
    expect(url.searchParams.has('sslrootcert')).toBe(false);
  });

  it('removes the separate passwords from the environment', () => {
    const env = composeDatabaseUrls(parts());
    expect(env.DB_APP_PASSWORD).toBeUndefined();
    expect(env.DB_SYSTEM_PASSWORD).toBeUndefined();
    expect(env.DATABASE_URL_OWNER).toBeUndefined();
  });

  it('refuses a half-configured login and leaves a local environment alone', () => {
    expect(() => composeDatabaseUrls({ ...parts(), DB_APP_PASSWORD: '' })).toThrow(/DB_APP/);
    expect(composeDatabaseUrls({ DATABASE_URL: 'x' })).toEqual({ DATABASE_URL: 'x' });
  });
});

describe('SCRAM verifier', () => {
  it('has the format PostgreSQL stores and does not contain the password', () => {
    const verifier = scramSha256Verifier('correct-horse-battery', Buffer.alloc(16, 1));
    expect(verifier).toMatch(
      /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$/,
    );
    expect(verifier).not.toContain('correct-horse-battery');
    expect(() => scramSha256Verifier('café')).toThrow(/ASCII/);
  });
});
