/**
 * SIM-DEVICE scenario runner.
 *
 * Usage (from client/): node tests/e2e/sim-device/device-runner.ts D01 Quick
 * Environment: SIM_SCENARIO_DIR, SIM_SERVER_URL, SIM_DB_PATH, SIM_PYTHON,
 *   SIM_SERIAL_A, SIM_SERIAL_B, SIM_RUN_ID, SIM_COMMIT.
 * Exit codes: 0 PASS, 1 NEEDS_FIX, 2 BLOCKED_ENV, 3 INVALID_EVIDENCE.
 */
import path from 'node:path';
import { collectDeviceEvidence, writeJson } from './device-observer.ts';
import { resetTestApps } from './cdp.ts';
import { runScenario, type ScenarioContext, type ScenarioResult } from './device-scenarios.ts';

const SCENARIOS = ['D01', 'D02', 'D03', 'D04', 'D05', 'D06'] as const;
type ScenarioId = (typeof SCENARIOS)[number];

class EnvBlockedError extends Error {}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

function elapsedSeconds(start: number): number {
  return Math.round((Date.now() - start) / 100) / 10;
}

async function main(): Promise<number> {
  const [scenarioArg, modeArg = 'Quick'] = process.argv.slice(2);
  if (!SCENARIOS.includes(scenarioArg as ScenarioId)) {
    throw new Error(`Unknown scenario: ${scenarioArg}`);
  }
  if (modeArg !== 'Quick' && modeArg !== 'Release') {
    throw new Error(`Unknown mode: ${modeArg}`);
  }
  const scenario = scenarioArg as ScenarioId;
  const mode = modeArg as 'Quick' | 'Release';
  const dir = requireEnv('SIM_SCENARIO_DIR');
  const baseUrl = requireEnv('SIM_SERVER_URL');
  const dbPath = requireEnv('SIM_DB_PATH');
  const serialA = requireEnv('SIM_SERIAL_A');
  const serialB = requireEnv('SIM_SERIAL_B');
  const runId = process.env.SIM_RUN_ID || path.basename(dir);
  const commit = process.env.SIM_COMMIT || '';
  const started = Date.now();
  const report: Record<string, unknown> = {
    run_id: runId,
    commit,
    mode,
    scenario,
    status: 'NEEDS_FIX',
    passed: 0,
    failed: 0,
    skipped: 0,
    assertion_ids: [],
    duration_s: 0,
    evidence: dir,
    details: {},
    checks: [],
  };
  let exitCode = 1;

  const ctx: ScenarioContext = {
    scenario,
    mode,
    baseUrl,
    dbPath,
    dir,
    serialA,
    serialB,
  };

  try {
    try {
      resetTestApps(serialA);
      resetTestApps(serialB);
    } catch (error) {
      throw new EnvBlockedError(`Device reset/authorization failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    let outcome: ScenarioResult;
    try {
      outcome = await runScenario(ctx);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/ENOTFOUND|ECONNREFUSED|fetch failed|adb|WebView|Failed to launch|not found|timed out waiting for/i.test(message) && /CDP|WebView|adb|launch|ENOTFOUND|ECONNREFUSED/.test(message)) {
        // Connection-layer failures are environment blockers unless they clearly come from product assertions.
        if (!/Assertion failed/.test(message)) {
          throw new EnvBlockedError(message);
        }
      }
      throw error;
    }
    const assertionIds = outcome.assertion_ids;
    const checkIds = new Set(outcome.checks.map((check) => check.id));
    const missing = assertionIds.filter((id) => !checkIds.has(id));
    const passed = outcome.checks.filter((check) => check.ok).length;
    const failed = outcome.checks.filter((check) => !check.ok).length;
    report.assertion_ids = assertionIds;
    report.details = outcome.details;
    report.checks = outcome.checks;
    report.passed = passed;
    report.failed = failed;
    report.skipped = 0;
    if (assertionIds.length === 0 || missing.length > 0 || passed + failed !== outcome.checks.length) {
      report.status = 'INVALID_EVIDENCE';
      report.error = `Assertion evidence incomplete: missing ${missing.join(', ')}`;
      exitCode = 3;
    } else if (failed > 0 || passed === 0) {
      report.status = 'NEEDS_FIX';
      exitCode = 1;
    } else {
      report.status = 'PASS';
      exitCode = 0;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    report.error = message;
    if (error instanceof EnvBlockedError) {
      report.status = 'BLOCKED_ENV';
      exitCode = 2;
    } else {
      report.status = 'NEEDS_FIX';
      exitCode = 1;
    }
  } finally {
    for (const [role, serial] of [['A', serialA], ['B', serialB]] as Array<[string, string]>) {
      try {
        const summary = collectDeviceEvidence(serial, role as 'A' | 'B', dir, 'runner-end');
        report[`evidence_${role}`] = summary;
      } catch (error) {
        report[`evidence_${role}_error`] = error instanceof Error ? error.message : String(error);
      }
    }
  }
  report.duration_s = elapsedSeconds(started);
  writeJson(path.join(dir, 'result.json'), report);
  writeJson(path.join(dir, 'tests.json'), report);
  console.log(JSON.stringify({ scenario, mode, status: report.status, passed: report.passed, failed: report.failed, assertion_ids: report.assertion_ids, duration_s: report.duration_s, error: report.error ?? null }));
  return exitCode;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 2;
  });
