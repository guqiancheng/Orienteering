import { defineConfig } from '@playwright/test';
import { join } from 'node:path';

const dir = process.env.SIM_DIR!;
export default defineConfig({
  testDir: '.', testMatch: /s0[1-6]-.*\.spec\.ts$/, workers: 1, retries: 0,
  timeout: 170_000, forbidOnly: true, expect: { timeout: 12_000 },
  outputDir: join(dir, 'artifacts'),
  reporter: [['list'], ['json', { outputFile: join(dir, 'tests.json') }]],
  use: { baseURL: 'http://127.0.0.1:15661', actionTimeout: 10_000,
    screenshot: 'only-on-failure', trace: 'retain-on-failure' },
});
