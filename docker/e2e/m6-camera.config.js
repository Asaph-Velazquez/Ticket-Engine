import { defineConfig } from '@playwright/test';

// Este recorrido crea una compra SIMULADA local. Nunca apuntarlo a un despliegue real.
export default defineConfig({
  testDir: './m6-tests',
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  outputDir: '/results/m6-camera-results',
  reporter: [['line'], ['json', { outputFile: '/results/m6-camera-report.json' }]],
  use: {
    baseURL: 'http://127.0.0.1:4000',
    browserName: 'chromium',
    colorScheme: 'dark',
    viewport: { width: 1440, height: 1000 },
    locale: 'es-MX',
    serviceWorkers: 'block',
    actionTimeout: 15_000,
    launchOptions: { args: ['--no-sandbox'] },
    screenshot: 'only-on-failure',
    trace: 'off',
    video: 'off',
  },
});
