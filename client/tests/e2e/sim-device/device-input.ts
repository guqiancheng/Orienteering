/**
 * Hardware-input adapters for SIM-DEVICE:
 *  - installs the simDebug media-input script into the target WebView via CDP
 *  - drives the independent com.orienteering.sim.location feed (LocationManager)
 *  - renders deterministic JPEG control-symbol photos as camera fixtures
 *  - reads the independent injection log and native app track files
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { deviceDelay, LOCATION_PACKAGE, shell, shellResult, SIM_PACKAGE, sleepSync } from './cdp.ts';

const MEDIA_SCRIPT_PATH = fileURLToPath(
  new URL('../../../android/app/src/simDebug/assets/sim/media-input.js', import.meta.url),
);

export const MEDIA_SCRIPT = readFileSync(MEDIA_SCRIPT_PATH, 'utf8');

/** Explicitly install the simDebug media script into the current SIM WebView via CDP. */
export async function installMediaInput(page: Page): Promise<{ source: string }> {
  // Also register the script for every new document so full-page navigations
  // inside the WebView keep the call observation (counters persist in sessionStorage).
  await page.addInitScript(MEDIA_SCRIPT);
  await page.evaluate(MEDIA_SCRIPT);
  const result = await page.evaluate(() => {
    const media = (window as unknown as { simMedia?: { source?: string } }).simMedia;
    return { source: media?.source ?? '' };
  });
  if (!result.source) throw new Error('media-input.js did not install on the SIM WebView');
  return result;
}

export async function setMediaInputs(
  page: Page,
  inputs: { qrDataUrl?: string | null; jpegDataUrl?: string | null },
): Promise<void> {
  // Full-page navigations drop page globals; install the CDP script on demand before use.
  await page.evaluate(MEDIA_SCRIPT);
  await page.evaluate((value) => {
    const media = (window as unknown as {
      simMedia?: { qr: string | null; jpeg: string | null; captures: number; scans: number };
    }).simMedia;
    if (!media) throw new Error('SIM media bridge not installed');
    if (value.qrDataUrl !== undefined) media.qr = value.qrDataUrl;
    if (value.jpegDataUrl !== undefined) media.jpeg = value.jpegDataUrl;
  }, inputs);
}

export async function mediaCounters(page: Page) {
  return page.evaluate(() => {
    const media = (window as unknown as { simMedia?: { captures: number; scans: number; requests: number } }).simMedia;
    if (!media || ![media.captures, media.scans, media.requests].every(Number.isInteger)) {
      throw new Error('Missing camera observation');
    }
    return { captures: media.captures, scans: media.scans, requests: media.requests };
  });
}

/** Render the deterministic control-symbol JPEG fixture (same shape as SIM-PC photos). */
export function generateSymbolJpeg(label: string, outPath: string): string {
  mkdirSync(path.dirname(outPath), { recursive: true });
  const python = process.env.SIM_PYTHON;
  if (!python) throw new Error('SIM_PYTHON is required to render JPEG fixtures');
  const script = [
    'import sys',
    'from PIL import Image, ImageDraw',
    'out, label = sys.argv[1], sys.argv[2]',
    'image = Image.new("RGB", (480, 360), "white")',
    'draw = ImageDraw.Draw(image)',
    'draw.polygon([(40, 40), (440, 320), (40, 320)], fill="orange")',
    'draw.text((190, 70), label, fill="black", font_size=64)',
    'image.save(out, quality=92)',
  ].join('\n');
  const result = spawnSync(python, ['-c', script, outPath, label], { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`JPEG fixture generation failed: ${result.stdout}${result.stderr}`);
  }
  const bytes = readFileSync(outPath);
  return `data:image/jpeg;base64,${bytes.toString('base64')}`;
}

export function pngFileToDataUrl(filePath: string): string {
  return `data:image/png;base64,${readFileSync(filePath).toString('base64')}`;
}

export function writeBase64File(filePath: string, base64: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, Buffer.from(base64, 'base64'));
}

export interface LocationRouteConfig {
  id: string;
  lat: number;
  lng: number;
  speedMps?: number;
  headingDeg?: number;
  shape?: 'loop' | 'out-back' | 'line' | 'checkpoint';
  legMeters?: number;
  driftMeters?: number;
  driftPeriodS?: number;
  pauseEveryS?: number;
  pauseDurationS?: number;
  intervalMs?: number;
  startDelayMs?: number;
  durationMs: number;
  seedPhase?: number;
}

export interface LocationFeedStatus {
  status: string;
  reason: string | null;
  source: string;
  routeId: string;
  startElapsedMs: number;
  injected: number;
  lastElapsedRealtimeNanos: number;
  updatedWallTimeMs: number;
  config?: Record<string, unknown>;
}

export function readLocationFeedStatus(serial: string): LocationFeedStatus | null {
  const result = shellResult(serial, `run-as ${LOCATION_PACKAGE} cat files/feed-status.json 2>/dev/null`);
  const text = result.stdout.trim();
  if (!text) return null;
  try {
    return JSON.parse(text) as LocationFeedStatus;
  } catch {
    return null;
  }
}

export function readLocationFeedRaw(serial: string): string {
  const result = shellResult(serial, `run-as ${LOCATION_PACKAGE} cat files/feed.ndjson 2>/dev/null`);
  return result.stdout;
}

export function startLocationFeed(serial: string, config: LocationRouteConfig): LocationFeedStatus {
  const b64 = Buffer.from(JSON.stringify(config), 'utf8').toString('base64url');
  const result = shellResult(
    serial,
    `am start -W -n ${LOCATION_PACKAGE}/.FeedController -a ${LOCATION_PACKAGE}.START --es config_b64 ${b64}`,
    30_000,
  );
  if (result.status !== 0 || !result.stdout.includes('Status: ok')) {
    throw new Error(`Location feed start failed: ${result.stdout}${result.stderr}`);
  }
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const status = readLocationFeedStatus(serial);
    if (status && status.routeId === config.id && status.status === 'RUNNING') {
      return status;
    }
    sleepSync(250);
  }
  throw new Error(`Location feed did not reach RUNNING for ${config.id}: ${JSON.stringify(readLocationFeedStatus(serial))}`);
}

export function stopLocationFeed(serial: string): LocationFeedStatus | null {
  shellResult(
    serial,
    `am start -W -n ${LOCATION_PACKAGE}/.FeedController -a ${LOCATION_PACKAGE}.STOP`,
    30_000,
  );
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const status = readLocationFeedStatus(serial);
    const pid = shellResult(serial, `pidof ${LOCATION_PACKAGE}`).stdout.trim();
    if (status && status.status === 'STOPPED') return status;
    if (!pid) return status;
    sleepSync(250);
  }
  return readLocationFeedStatus(serial);
}

export async function waitLocationFeedSettled(serial: string, timeoutMs: number): Promise<LocationFeedStatus | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = readLocationFeedStatus(serial);
    if (status && status.status !== 'RUNNING') return status;
    await deviceDelay(1000);
  }
  return readLocationFeedStatus(serial);
}

export function readNativeTrackFiles(serial: string): Array<{ name: string; content: string }> {
  const listing = shell(serial, `run-as ${SIM_PACKAGE} sh -c 'if [ -d files/tracks ]; then ls -1 files/tracks; fi'`);
  const files: Array<{ name: string; content: string }> = [];
  for (const line of listing.split('\n')) {
    const name = line.trim();
    if (!name) continue;
    const result = shellResult(serial, `run-as ${SIM_PACKAGE} cat files/tracks/${name} 2>/dev/null`, 60_000);
    if (result.status !== 0) throw new Error('Native track read failed');
    files.push({ name, content: result.stdout });
  }
  return files;
}

export function readAppFile(serial: string, relativePath: string): string {
  const result = shellResult(serial, `run-as ${SIM_PACKAGE} cat ${relativePath} 2>/dev/null`, 60_000);
  return result.stdout;
}

export function listAppFiles(serial: string, relativeDir: string): string[] {
  const result = shellResult(serial, `run-as ${SIM_PACKAGE} ls -1 ${relativeDir} 2>/dev/null`);
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

export function locationAppDataPresent(serial: string): boolean {
  const out = shellResult(serial, `run-as ${LOCATION_PACKAGE} ls files 2>/dev/null`).stdout;
  return out.includes('feed.ndjson');
}
