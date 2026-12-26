import { defineConfig } from '@playwright/test';
import { basename, join } from 'node:path';

const dir = process.env.SIM_DIR!;
// Playwright's CLI filter also matches parent directories such as batch-…-S01-a1.
// The coordinator gives each story its own SIM_DIR and backend.
const story = basename(dir).toLowerCase();
if (!/^s0[1-6]$/.test(story)) throw new Error('Expected SIM_DIR ending in S01–S06');

export default defineConfig({
  testDir: '.', testMatch: `**/${story}-*.spec.ts`, workers: 1, retries: 0,
  timeout: 170_000, forbidOnly: true, expect: { timeout: 12_000 },
  outputDir: join(dir, 'artifacts'),
  reporter: [['list'], ['json', { outputFile: join(dir, 'tests.json') }]],
  use: { baseURL: 'http://127.0.0.1:15661', actionTimeout: 10_000,
    screenshot: 'only-on-failure', trace: 'retain-on-failure' },
});
