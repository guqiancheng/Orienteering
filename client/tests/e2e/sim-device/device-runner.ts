/**
 * SIM-DEVICE scenario runner.
 *
 * Usage (from client/): node tests/e2e/sim-device/device-runner.ts D01 Quick
 * Environment: SIM_SCENARIO_DIR, SIM_SERVER_URL, SIM_DB_PATH, SIM_PYTHON,
 *   SIM_SERIAL_A, SIM_SERIAL_B, SIM_RUN_ID, SIM_COMMIT.
 * Exit codes: 0 PASS, 1 NEEDS_FIX, 2 BLOCKED_ENV, 3 INVALID_EVIDENCE.
 */
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { collectDeviceEvidence, writeJson, EvidenceError, redact } from './device-observer.ts';
import { resetTestApps } from './cdp.ts';
import { runScenario, type ScenarioContext, type ScenarioResult } from './device-scenarios.ts';

const SCENARIOS = ['D01', 'D02', 'D03', 'D04', 'D05', 'D06'] as const;
type ScenarioId = (typeof SCENARIOS)[number];

const expected: Record<ScenarioId, string[]> = {
  D01: ['F01','F02','M03','M04','M05'],
  D02: ['M08','M09','M12','M13','M14'],
  D03: ['F07','F08','F09','F21','M10','M11'],
  D04: ['F04','F05','F06'],
  D05: ['F10','F11','F12','F20'],
  D06: ['F03','F13','F14','F15','F16','F17'],
};

export function validChecks(id: ScenarioId, result: ScenarioResult): boolean {
  const exact = (ids: string[]) => ids.length === expected[id].length && expected[id].every(key => ids.includes(key));
  return exact(result.assertion_ids) && exact(result.checks.map(check => check.id)) &&
    result.checks.every(check => typeof check.ok === 'boolean' && Boolean(check.evidence.trim())) &&
    (id !== 'D04' || ['A','B'].every(role => {
      const coverage = result.details['coverage_' + role] as {pass?:boolean; samples?:object; windows?:object; injection?:object};
      return typeof coverage?.pass === 'boolean' && coverage.samples && coverage.windows && coverage.injection &&
        (coverage.pass || !result.checks.find(check => check.id === 'F06')?.ok);
    }));
}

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
    assertion_ids: expected[scenario],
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
    completed: [],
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
      if (error instanceof EvidenceError) throw error;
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
    const passed = outcome.checks.filter((check) => check.ok).length;
    const failed = outcome.checks.filter((check) => !check.ok).length;
    report.assertion_ids = assertionIds;
    report.details = outcome.details;
    report.checks = outcome.checks;
    report.passed = passed;
    report.failed = failed;
    report.skipped = 0;
    if (!validChecks(scenario, outcome)) {
      report.status = 'INVALID_EVIDENCE';
      report.error = 'Missing, duplicate, unknown or empty assertion evidence';
      report.passed = 0;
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
    report.completed_before_failure = ctx.completed;
    report.passed = ctx.completed.length;
    report.failed_step = scenario + ': ' + message.split('\n')[0];
    if (error instanceof EvidenceError) {
      report.status = 'INVALID_EVIDENCE';
      exitCode = 3;
    } else if (error instanceof EnvBlockedError) {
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
        if (exitCode !== 2) {
          report.status = 'INVALID_EVIDENCE';
          report.failed_step = 'runner-end/' + role;
          exitCode = 3;
        }
      }
    }
  }
  if (exitCode !== 0 && !report.failed) report.failed = 1;
  if (exitCode !== 0 && !report.failed_step) report.failed_step = scenario + ': ' + (report.error ?? 'failed checks');
  report.duration_s = elapsedSeconds(started);
  writeJson(path.join(dir, 'result.json'), report);
  writeJson(path.join(dir, 'tests.json'), report);
  console.log(JSON.stringify({ scenario, mode, status: report.status, passed: report.passed, failed: report.failed, assertion_ids: report.assertion_ids, duration_s: report.duration_s, error: redact(String(report.error ?? report.failed_step ?? '')) || null }));
  return exitCode;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(redact(error instanceof Error ? error.stack ?? error.message : String(error)));
    process.exitCode = 2;
  });
