/**
 * M5-1 web-admin Playwright config (authorized path: client/tests/e2e/).
 *
 * Run from the client directory:
 *   pnpm exec playwright test -c tests/e2e/playwright.config.ts
 *
 * Isolation: backend on 18471 and vite dev server on 15471, with a dedicated
 * DATA_DIR / SQLite file under M5_E2E_RUNTIME_DIR (default: a per-user temp
 * directory). Never points at the GATE-3/GATE-4 services or acceptance data.
 *
 * AMap keys are passed through from the environment (VITE_AMAP_JS_KEY /
 * VITE_AMAP_SECURITY_CODE / AMAP_WEB_SERVICE_KEY); no secrets live in the repo.
 * The `pnpm test:e2e` script still targets the default root config location;
 * changing package.json is outside this task's authorized paths.
 */
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig } from '@playwright/test';

const E2E_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_DIR = path.resolve(E2E_DIR, '..', '..');
const SERVER_DIR = path.resolve(CLIENT_DIR, '..', 'server');

const RUNTIME_DIR =
  process.env.V2_E2E_RUNTIME_DIR?.trim() ||
  process.env.M5_E2E_RUNTIME_DIR?.trim() ||
  path.join(os.tmpdir(), 'orienteering-m5-e2e');
const DATA_DIR = path.join(RUNTIME_DIR, 'data');
mkdirSync(DATA_DIR, { recursive: true });
const DATABASE_URL = `sqlite:///${path.join(DATA_DIR, 'app.db').replaceAll('\\', '/')}`;

export const E2E_ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD?.trim() || 'e2e-admin-password';
const BACKEND_PORT = Number(process.env.E2E_BACKEND_PORT?.trim() || '18471');
const FRONTEND_PORT = Number(process.env.E2E_FRONTEND_PORT?.trim() || '15471');
const BACKEND_URL = `http://127.0.0.1:${BACKEND_PORT}`;
const FRONTEND_URL = `http://127.0.0.1:${FRONTEND_PORT}`;
const JSON_REPORT_FILE =
  process.env.E2E_JSON_REPORT?.trim() || path.join(RUNTIME_DIR, 'playwright-report.json');

const amapEnv: Record<string, string> = {};
for (const name of ['AMAP_WEB_SERVICE_KEY', 'VITE_AMAP_JS_KEY', 'VITE_AMAP_SECURITY_CODE']) {
  const value = process.env[name]?.trim();
  if (value) amapEnv[name] = value;
}

export default defineConfig({
  testDir: E2E_DIR,
  outputDir: path.join(RUNTIME_DIR, 'test-results'),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['json', { outputFile: JSON_REPORT_FILE }]],
  use: {
    baseURL: FRONTEND_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    viewport: { width: 1440, height: 900 },
  },
  webServer: [
    {
      command: `uv run alembic upgrade head && uv run uvicorn app.main:app --host 127.0.0.1 --port ${BACKEND_PORT}`,
      cwd: SERVER_DIR,
      url: `${BACKEND_URL}/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        DATA_DIR,
        DATABASE_URL,
        ADMIN_PASSWORD: E2E_ADMIN_PASSWORD,
        APP_SECRET_KEY: 'm5-e2e-secret-key-for-orienteering-web-tests',
        PUBLIC_BASE_URL: BACKEND_URL,
        REVIEW_WINDOW_SECONDS: '120',
        ...amapEnv,
      },
    },
    {
      command: `pnpm dev:web --port ${FRONTEND_PORT} --strictPort`,
      cwd: CLIENT_DIR,
      url: `${FRONTEND_URL}/login`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        VITE_API_PROXY_TARGET: BACKEND_URL,
        ...amapEnv,
      },
    },
  ],
});
