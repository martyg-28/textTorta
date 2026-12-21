import { ConfigError } from '@texttorta/core';
import { describe, expect, it } from 'vitest';
import { loadWebConfig } from './app';

describe('web startup configuration', () => {
  it('refuses the sandbox messaging provider when TT_ENV=production', () => {
    let issues: readonly string[] = [];
    try {
      loadWebConfig({ TT_ENV: 'production', MESSAGING_PROVIDER: 'sandbox' });
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      issues = error.issues;
    }
    expect(issues).toContain(
      'MESSAGING_PROVIDER: invalid (the sandbox provider is not allowed when TT_ENV=production)',
    );
  });
});
