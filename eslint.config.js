import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import texttorta from './tools/eslint/index.js';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/.next/**',
      '**/dist/**',
      '**/coverage/**',
      '**/cdk.out/**',
      'legacy/**',
      'apps/web/next-env.d.ts',
      // Deliberately violating files: tools/eslint/log-safety.fixture.test.js lints them and expects failures.
      'tools/eslint/fixtures/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/ban-ts-comment': 'error',
    },
  },
  {
    // Log safety (see tools/eslint/log-safety.js): every logging call in the repository.
    files: ['**/*.{ts,tsx,js,mjs}'],
    plugins: { texttorta },
    rules: { 'texttorta/safe-log-calls': 'error' },
  },
  {
    // The two files that implement the sinks necessarily handle messages as variables.
    files: ['packages/core/src/logger/index.ts', 'packages/core/src/logger/fields.ts'],
    rules: { 'texttorta/safe-log-calls': 'off' },
  },
);
