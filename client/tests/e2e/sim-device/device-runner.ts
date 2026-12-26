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
import { adbArgs, deviceDelay, resetTestApps, shellResult } from './cdp.ts';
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

const D02_PHASE_ASSERTIONS: Record<string, string[]> = {
  A1: ['M12'],
  B: ['M13'],
  A2: ['M08', 'M09', 'M14'],
};

export function validChecks(id: ScenarioId, result: ScenarioResult): boolean {
  const chainPhase = String(result.details['chain_phase'] ?? '');
  const stagedRole = String(result.details['stage_role'] ?? '');
  const required = id === 'D02' && chainPhase && D02_PHASE_ASSERTIONS[chainPhase]
    ? D02_PHASE_ASSERTIONS[chainPhase]
    : expected[id];
  const exact = (ids: string[], wanted: string[]) => ids.length === wanted.length && wanted.every(key => ids.includes(key));
  const base = exact(result.assertion_ids, required) && exact(result.checks.map(check => check.id), required) &&
    result.checks.every(check => typeof check.ok === 'boolean' && Boolean(check.evidence.trim()));
  if (!base) return false;
  if (id !== 'D04') return true;
  const roles = stagedRole ? [stagedRole] : ['A', 'B'];
  return roles.every(role => {
    const coverage = result.details['coverage_' + role] as {pass?:boolean; samples?:object; windows?:object; injection?:object};
    return typeof coverage?.pass === 'boolean' && coverage.samples && coverage.windows && coverage.injection &&
      (coverage.pass || !result.checks.find(check => check.id === 'F06')?.ok);
  });
}

function readDeviceEndpoint(role: 'A' | 'B', serial: string): Record<string, unknown> {
  const fallbackType = process.env['SIM_ENDPOINT_TYPE_' + role] || 'real_device';
  try {
    const reading = shellResult(serial, 'getprop ro.product.model; getprop ro.product.name; getprop ro.build.version.release; getprop ro.build.version.sdk; getprop ro.kernel.qemu; getprop ro.boot.qemu; getprop ro.build.characteristics; getprop ro.serialno');
    const lines = reading.stdout.replace(/\r/g, '').split('\n').map(line => line.trim());
    const qemuKernel = lines[4] ?? '';
    const qemuBoot = lines[5] ?? '';
    const characteristics = lines[6] ?? '';
    const roSerialNo = lines[7] ?? '';
    const isEmulator = qemuKernel === '1' || qemuBoot === '1' || /emulator/i.test(characteristics) || (lines[1] ?? '').startsWith('sdk_');
    return {
      role,
      serial,
      ro_serialno: roSerialNo,
      model: lines[0] ?? '',
      product: lines[1] ?? '',
      android_release: lines[2] ?? '',
      sdk: lines[3] ?? '',
      endpoint_type: isEmulator ? 'android_emulator' : 'real_device',
      is_emulator: isEmulator,
      hardware_markers: {
        ro_kernel_qemu: qemuKernel,
        ro_boot_qemu: qemuBoot,
        ro_build_characteristics: characteristics,
        is_emulator: isEmulator,
      },
      declared_endpoint_type: fallbackType,
    };
  } catch {
    return { role, serial, endpoint_type: fallbackType, is_emulator: fallbackType === 'android_emulator', hardware_markers: { is_emulator: fallbackType === 'android_emulator' }, identity_error: true };
  }
}

function classifyAdbState(serial: string): 'device' | 'unauthorized' | 'offline' | 'missing' | 'unknown' {
  const res = adbArgs(serial, ['get-state'], 10_000);
  const combined = `${res.stdout}\n${res.stderr}`.toLowerCase();
  if (res.status === 0 && res.stdout.trim() === 'device') return 'device';
  if (combined.includes('unauthorized')) return 'unauthorized';
  if (combined.includes('offline')) return 'offline';
  if (combined.includes('not found')) return 'missing';
  return 'unknown';
}

async function ensureAdbReadyBeforeBusiness(serial: string, role: 'A' | 'B'): Promise<void> {
  // Never run global adb kill-server/start-server here; retry only transient offline/missing states.
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const state = classifyAdbState(serial);
    if (state === 'device') return;
    if (state === 'unauthorized') {
      throw new EnvBlockedError(`ADB device ${role} (${serial}) is unauthorized; accept USB debugging prompt before retrying`);
    }
    if (attempt < 3) await deviceDelay(1200);
  }
  throw new EnvBlockedError(`ADB device ${role} (${serial}) did not reach 'device' state after bounded retries`);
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
  const serialA = process.env.SIM_SERIAL_A || '';
  const serialB = process.env.SIM_SERIAL_B || '';
  const runId = process.env.SIM_RUN_ID || path.basename(dir);
  const commit = process.env.SIM_COMMIT || '';
  const stageRoleRaw = (process.env.SIM_STAGE_ROLE || '').toUpperCase();
  const stageRole = stageRoleRaw === 'A' || stageRoleRaw === 'B' ? stageRoleRaw as 'A' | 'B' : '';
  const chainPhaseRaw = (process.env.SIM_D02_PHASE || '').toUpperCase();
  const chainPhase = ['A1', 'B', 'A2'].includes(chainPhaseRaw) ? chainPhaseRaw : '';
  const chainDir = process.env.SIM_CHAIN_DIR || '';
  const singleRoleScenarios = ['D03', 'D04', 'D05', 'D06'];
  const activeRoles: Array<'A' | 'B'> = singleRoleScenarios.includes(scenario) && stageRole
    ? [stageRole]
    : scenario === 'D02' && chainPhase
      ? [chainPhase === 'B' ? 'B' : 'A']
      : ['A', 'B'];
  for (const role of activeRoles) {
    if (!(role === 'A' ? serialA : serialB)) {
      throw new Error(`Missing required environment variable SIM_SERIAL_${role}`);
    }
  }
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

  const rawD04Duration = Number(process.env.SIM_D04_DURATION_S || '120');
  const d04DurationS = Number.isFinite(rawD04Duration) && rawD04Duration >= 120 ? Math.round(rawD04Duration) : 120;
  const ctx: ScenarioContext = {
    scenario,
    mode,
    baseUrl,
    dbPath,
    dir,
    serialA,
    serialB,
    completed: [],
    stageRole,
    chainPhase,
    chainDir,
    d04DurationS,
  };

  try {
    for (const role of activeRoles) {
      await ensureAdbReadyBeforeBusiness(role === 'A' ? serialA : serialB, role);
    }
    try {
      if (chainPhase) {
        // Preserve app data and device state across A->B->A phases; each device is cleaned once
        // when it first enters the chain, and A2 intentionally keeps A's offline race state.
        if (chainPhase === 'A1') resetTestApps(serialA);
        else if (chainPhase === 'B') resetTestApps(serialB);
      } else {
        for (const role of activeRoles) resetTestApps(role === 'A' ? serialA : serialB);
      }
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
    if (outcome.partial_scope) report.partial_scope = outcome.partial_scope;
    if (outcome.chain_phase) report.chain_phase = outcome.chain_phase;
    if (outcome.chain_id) report.chain_id = outcome.chain_id;
    const endpoints = activeRoles.map(role => readDeviceEndpoint(role, role === 'A' ? serialA : serialB));
    outcome.details.device_endpoints = endpoints;
    if (stageRole) outcome.details.stage_role = stageRole;
    if (chainPhase) outcome.details.chain_phase = chainPhase;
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
    for (const role of activeRoles) {
      const serial = role === 'A' ? serialA : serialB;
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
