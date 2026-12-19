import { test as base, expect } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

export const dir = process.env.SIM_DIR!;
export const web = 'http://127.0.0.1:15661';
export const mobile = 'http://127.0.0.1:15662';
export const backend = 'http://127.0.0.1:18661';
export const otherBackend = 'http://127.0.0.1:18662';
export function artifact(name: string) { return join(dir, name); }
export function verify(...args: string[]) {
  return execFileSync(process.env.SIM_PYTHON!, ['tests/heavy/sim_pc/evidence.py', ...args],
    { cwd: '../server', encoding: 'utf8' });
}
export function fixture(...args: string[]) {
  return execFileSync(process.env.SIM_PYTHON!, ['tests/heavy/sim_pc/fixtures.py', ...args],
    { cwd: '../server', encoding: 'utf8' });
}
export function done(scenario: string, ids: string[], details: object = {}) {
  writeFileSync(artifact('checks.json'), JSON.stringify({scenario, assertion_ids: ids, details}));
}

export const test = base.extend<{ builds: void }>({
  builds: [async ({}, use) => {
    const servers = [];
    try {
      for (const [port, target] of [[15661, 'web'], [15662, 'mobile']] as const) {
        const server = await import('vite').then(({ preview }) => preview({
          configFile: false, root: process.cwd(), build: { outDir: 'dist-' + target },
          preview: { host: '127.0.0.1', port, strictPort: true, proxy: { '/api': backend } },
        }));
        servers.push(server);
      }
      await use();
    } finally {
      for (const s of servers) await s.close();
    }
  }, { auto: true }],
});
export { expect };
