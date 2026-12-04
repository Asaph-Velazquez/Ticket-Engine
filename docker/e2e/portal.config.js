import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './portal-tests', workers: 1, retries: 0, timeout: 90_000,
  expect: { timeout: 15_000 }, outputDir: '/results/portal-results',
  reporter: [['line'], ['json', { outputFile: '/results/portal-report.json' }]],
  use: { baseURL: 'http://localhost:8080', browserName: 'chromium', colorScheme: 'dark', viewport: { width: 1440, height: 1000 }, locale: 'es-MX', serviceWorkers: 'block', actionTimeout: 15_000, launchOptions: { args: ['--no-sandbox'] }, screenshot: 'only-on-failure', trace: 'off', video: 'off' },
});
