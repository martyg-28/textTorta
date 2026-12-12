import { defineConfig, devices } from '@playwright/test';

const webPort = Number(process.env.E2E_WEB_PORT ?? '3100');
const baseURL = `http://127.0.0.1:${webPort}`;

// If Playwright cannot find its own Chromium (for example a machine with a browser installed elsewhere),
// point this variable at an executable. Unset, Playwright uses the browser it installed itself.
const executablePath = process.env.PW_CHROMIUM_EXECUTABLE_PATH;

export default defineConfig({
  testDir: 'e2e/tests',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: process.env.CI !== undefined,
  timeout: 30_000,
  expect: { timeout: 7_000 },
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  outputDir: 'test-results',
  use: {
    baseURL,
    trace: 'off',
    video: 'off',
    screenshot: 'off',
    ...devices['Desktop Chrome'],
    ...(executablePath === undefined ? {} : { launchOptions: { executablePath } }),
  },
  webServer: {
    // Builds nothing: `npm run build` must have run. Starts the database, the test provider and the server.
    command: 'node --import tsx e2e/support/run-stack.ts',
    url: `${baseURL}/api/health`,
    reuseExistingServer: false,
    timeout: 120_000,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 15_000 },
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
