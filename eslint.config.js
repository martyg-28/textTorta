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
    // Type-aware rules: a promise that nobody awaits loses its error (QA-01). They need the type checker, so
    // they apply to the TypeScript projects only (the root and each workspace have their own tsconfig).
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
    },
  },
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/ban-ts-comment': 'error',
    },
  },
  {
    // Log safety (see tools/eslint/log-safety.js): every logging call in the repository. No `console` and no
    // process.stdout/stderr anywhere: output goes through the logger or logLine / logFailure, which sanitise it
    // at run time. Command-line entrypoints use logFailure (a fixed message and a scrubbed error class).
    files: ['**/*.{ts,tsx,js,mjs}'],
    plugins: { texttorta },
    rules: {
      'texttorta/safe-log-calls': 'error',
      'texttorta/no-raw-output': 'error',
      'texttorta/no-console': 'error',
    },
  },
  {
    // The files that implement the log pipeline necessarily handle messages and fields as variables.
    files: [
      'packages/core/src/logger/{index,fields,line,sanitize,logging}.ts',
      'packages/core/src/logger/sink.ts',
    ],
    rules: { 'texttorta/safe-log-calls': 'off' },
  },
  {
    // The only file that writes a line to the console.
    files: ['packages/core/src/logger/sink.ts'],
    rules: { 'texttorta/no-console': 'off', 'texttorta/no-raw-output': 'off' },
  },
);
