import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['{apps,packages,e2e}/**/*.test.ts', 'tools/**/*.test.js'],
          exclude: [
            '**/node_modules/**',
            '**/dist/**',
            '**/.next/**',
            '**/*.integration.test.ts',
            '**/*.build.test.ts',
          ],
        },
      },
      {
        test: {
          name: 'integration',
          globalSetup: ['./vitest.global-setup.ts'],
          include: ['{apps,packages,e2e}/**/*.integration.test.ts'],
          exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**'],
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
      {
        // Needs build output: `npm run test:build` after `npm run build`. Not part of `npm test`.
        test: {
          name: 'build',
          include: ['e2e/**/*.build.test.ts'],
          exclude: ['**/node_modules/**'],
        },
      },
    ],
  },
});
