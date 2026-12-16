import { defineConfig } from 'vitest/config';

// Unit tests only (no database): the pure modules Stryker mutates.
export default defineConfig({
  test: {
    include: ['packages/core/src/**/*.test.ts', 'apps/web/lib/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/*.integration.test.ts'],
  },
});
