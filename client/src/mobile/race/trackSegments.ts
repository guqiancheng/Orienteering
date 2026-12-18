import type { components } from '../../shared/api/schema';

export type TrackUploadRequest = components['schemas']['TrackUploadRequest'];
export type TrackUploadResponse = components['schemas']['TrackUploadResponse'];

export interface LastStopRecord {
  reason?: string;
  bootId?: string | null;
  segmentFile?: string | null;
  pointCount?: number;
  stoppedAtWallMs?: number;
  startedElapsedRealtimeNanos?: number;
}

export interface NativeTrackPointLine {
  bootId: string | null;
  elapsedRealtimeNanos: number;
  lng: number;
  lat: number;
  accuracy: number | null;
  timestamp: number | null;
}

export interface TrackPointPayload {
  lng_wgs84: number;
  lat_wgs84: number;
  accuracy_m?: number | null;
  elapsed_ms: number;
  captured_at_device?: number | null;
}

export interface PackedTrackSegment {
  file: string;
  segmentKey: string;
  startBootId: string;
  startElapsedMs: number;
  pointCount: number;
  pointsGzipBase64: string;
}

const TRACK_POINTS_NDJSON_FILENAME_SUFFIX = '.ndjson';
const MAX_SEGMENT_KEY_LENGTH = 255;

export function parseLastStopRecord(text: string | null | undefined): LastStopRecord | null {
  if (!text) {
    return null;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const raw = parsed as Record<string, unknown>;
    return {
      reason: typeof raw.reason === 'string' ? raw.reason : undefined,
      bootId: typeof raw.bootId === 'string' ? raw.bootId : null,
      segmentFile: typeof raw.segmentFile === 'string' ? raw.segmentFile : null,
      pointCount: typeof raw.pointCount === 'number' ? raw.pointCount : undefined,
      stoppedAtWallMs:
        typeof raw.stoppedAtWallMs === 'number' && Number.isFinite(raw.stoppedAtWallMs)
          ? raw.stoppedAtWallMs
          : undefined,
      startedElapsedRealtimeNanos:
        typeof raw.startedElapsedRealtimeNanos === 'number' &&
        Number.isFinite(raw.startedElapsedRealtimeNanos)
          ? raw.startedElapsedRealtimeNanos
          : undefined,
    };
  } catch {
    return null;
  }
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function parseNativeTrackPoints(ndjson: string): NativeTrackPointLine[] {
  const points: NativeTrackPointLine[] = [];
  for (const line of ndjson.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // A crash may leave a truncated trailing line; skip it instead of blocking upload.
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      continue;
    }
    const raw = parsed as Record<string, unknown>;
    const nanos = finiteNumber(raw.elapsedRealtimeNanos);
    const lng = finiteNumber(raw.lng);
    const lat = finiteNumber(raw.lat);
    if (
      nanos === null ||
      nanos < 0 ||
      lng === null ||
      lat === null ||
      lng < -180 ||
      lng > 180 ||
      lat < -90 ||
      lat > 90
    ) {
      continue;
    }
    const accuracyRaw = finiteNumber(raw.accuracy);
    const accuracy =
      accuracyRaw !== null && accuracyRaw >= 0 && accuracyRaw <= 1000 ? accuracyRaw : null;
    const timestampRaw = finiteNumber(raw.timestamp);
    points.push({
      bootId: typeof raw.bootId === 'string' && raw.bootId ? raw.bootId : null,
      elapsedRealtimeNanos: nanos,
      lng,
      lat,
      accuracy,
      timestamp: timestampRaw !== null && timestampRaw > 0 ? Math.round(timestampRaw) : null,
    });
  }
  return points;
}

export function buildSegmentKey(
  deviceId: string | null | undefined,
  bootId: string,
  startElapsedMs: number,
): string {
  const device = (deviceId || 'device').slice(0, 80);
  const boot = (bootId || 'boot').slice(0, 80);
  const key = `${device}:${boot}:${Math.max(0, Math.round(startElapsedMs))}`;
  return key.slice(0, MAX_SEGMENT_KEY_LENGTH);
}

export function normalizeWgs84TrackPoints(
  points: NativeTrackPointLine[],
  options: { startNanos?: number | null } = {},
): { startElapsedMs: number; points: TrackPointPayload[] } {
  if (points.length === 0) {
    return { startElapsedMs: 0, points: [] };
  }
  const firstNanos = points[0].elapsedRealtimeNanos;
  const providedStart = options.startNanos;
  const baseNanos =
    typeof providedStart === 'number' && Number.isFinite(providedStart) && providedStart >= 0
      ? Math.min(providedStart, firstNanos)
      : firstNanos;
  const normalized: TrackPointPayload[] = [];
  for (const point of points) {
    const elapsedMs = Math.max(0, Math.round((point.elapsedRealtimeNanos - baseNanos) / 1_000_000));
    const payload: TrackPointPayload = {
      lng_wgs84: point.lng,
      lat_wgs84: point.lat,
      accuracy_m: point.accuracy,
      elapsed_ms: elapsedMs,
    };
    if (point.timestamp !== null) {
      payload.captured_at_device = point.timestamp;
    }
    normalized.push(payload);
  }
  return {
    startElapsedMs: Math.max(0, Math.floor(baseNanos / 1_000_000)),
    points: normalized,
  };
}

export function serializeTrackPointsNdjson(points: TrackPointPayload[]): string {
  return points.map((point) => `${JSON.stringify(point)}\n`).join('');
}

const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Dependency-free gzip encoder using stored deflate blocks (fallback when CompressionStream is absent). */
export function gzipStoredBytes(input: Uint8Array): Uint8Array {
  const maxBlock = 0xffff;
  const blockCount = Math.max(1, Math.ceil(input.length / maxBlock));
  const output = new Uint8Array(10 + input.length + blockCount * 5 + 8);
  let offset = 0;
  output.set([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff], offset);
  offset += 10;
  if (input.length === 0) {
    output.set([0x01, 0x00, 0x00, 0xff, 0xff], offset);
    offset += 5;
  } else {
    let position = 0;
    while (position < input.length) {
      const length = Math.min(maxBlock, input.length - position);
      const isFinal = position + length >= input.length;
      output[offset] = isFinal ? 0x01 : 0x00;
      output[offset + 1] = length & 0xff;
      output[offset + 2] = (length >>> 8) & 0xff;
      const inverted = ~length & 0xffff;
      output[offset + 3] = inverted & 0xff;
      output[offset + 4] = (inverted >>> 8) & 0xff;
      offset += 5;
      output.set(input.subarray(position, position + length), offset);
      offset += length;
      position += length;
    }
  }
  const checksum = crc32(input);
  const size = input.length >>> 0;
  output[offset] = checksum & 0xff;
  output[offset + 1] = (checksum >>> 8) & 0xff;
  output[offset + 2] = (checksum >>> 16) & 0xff;
  output[offset + 3] = (checksum >>> 24) & 0xff;
  output[offset + 4] = size & 0xff;
  output[offset + 5] = (size >>> 8) & 0xff;
  output[offset + 6] = (size >>> 16) & 0xff;
  output[offset + 7] = (size >>> 24) & 0xff;
  return output;
}

export async function gzipBytes(input: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream !== 'undefined' && typeof Response !== 'undefined') {
    try {
      const stream = new Blob([input as BlobPart])
        .stream()
        .pipeThrough(new CompressionStream('gzip'));
      const buffer = await new Response(stream).arrayBuffer();
      return new Uint8Array(buffer);
    } catch {
      // Fall through to the stored-block encoder on unusual WebView implementations.
    }
  }
  return gzipStoredBytes(input);
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

export function packTrackSegment(input: {
  file: string;
  text: string;
  deviceId: string | null | undefined;
  lastStop?: LastStopRecord | null;
}): Promise<PackedTrackSegment | null> {
  const nativePoints = parseNativeTrackPoints(input.text);
  if (nativePoints.length === 0) {
    return Promise.resolve(null);
  }
  const lastStop = input.lastStop ?? null;
  const matchingStop =
    lastStop && lastStop.segmentFile === input.file ? lastStop : null;
  const bootId =
    nativePoints[0].bootId ?? matchingStop?.bootId ?? 'boot';
  const { startElapsedMs, points } = normalizeWgs84TrackPoints(nativePoints, {
    startNanos: matchingStop?.startedElapsedRealtimeNanos ?? null,
  });
  const serialized = serializeTrackPointsNdjson(points);
  const encoded = new TextEncoder().encode(serialized);
  return gzipBytes(encoded).then((compressed) => ({
    file: input.file,
    segmentKey: buildSegmentKey(input.deviceId, bootId, startElapsedMs),
    startBootId: bootId,
    startElapsedMs,
    pointCount: points.length,
    pointsGzipBase64: bytesToBase64(compressed),
  }));
}

export interface TrackSegmentReadFailure {
  file: string;
  error: unknown;
}

export interface CollectTrackSegmentsResult {
  segments: PackedTrackSegment[];
  failedFiles: TrackSegmentReadFailure[];
  lastStopError: unknown | null;
}

export async function collectTrackSegmentsDetailed(input: {
  deviceId: string | null | undefined;
  files: string[];
  readText: (file: string) => Promise<string>;
  readLastStop?: () => Promise<string | null>;
}): Promise<CollectTrackSegmentsResult> {
  let lastStopText: string | null = null;
  let lastStopError: unknown | null = null;
  if (input.readLastStop) {
    try {
      lastStopText = await input.readLastStop();
    } catch (error) {
      lastStopError = error;
    }
  }
  const lastStop = parseLastStopRecord(lastStopText);
  const files = [...new Set(input.files)]
    .filter((file) => file.endsWith(TRACK_POINTS_NDJSON_FILENAME_SUFFIX))
    .sort();
  const segments: PackedTrackSegment[] = [];
  const failedFiles: TrackSegmentReadFailure[] = [];
  for (const file of files) {
    let text: string;
    try {
      text = await input.readText(file);
    } catch (error) {
      failedFiles.push({ file, error });
      continue;
    }
    try {
      const packed = await packTrackSegment({
        file,
        text,
        deviceId: input.deviceId,
        lastStop,
      });
      if (packed) {
        segments.push(packed);
      }
    } catch (error) {
      failedFiles.push({ file, error });
    }
  }
  return { segments, failedFiles, lastStopError };
}

export async function collectTrackSegments(input: {
  deviceId: string | null | undefined;
  files: string[];
  readText: (file: string) => Promise<string>;
  readLastStop?: () => Promise<string | null>;
}): Promise<PackedTrackSegment[]> {
  const result = await collectTrackSegmentsDetailed(input);
  return result.segments;
}

export type TrackGapReason = 'DEVICE_CHANGE' | 'BOOT_CHANGE';

export interface TrackGapSummary {
  hasGap: boolean;
  reasons: TrackGapReason[];
}

/**
 * Detects cross-device / cross-boot breaks in ordered segment keys
 * (`<device>:<boot>:<start>`), matching the server stitching gap markers.
 */
export function detectTrackSegmentGaps(keys: readonly string[]): TrackGapSummary {
  const reasons = new Set<TrackGapReason>();
  let previousDevice: string | null = null;
  let previousBoot: string | null = null;
  for (const key of keys) {
    const parts = key.split(':');
    if (parts.length < 2) {
      continue;
    }
    const device = parts[0];
    const boot = parts[1];
    if (previousDevice !== null) {
      if (device !== previousDevice) {
        reasons.add('DEVICE_CHANGE');
      } else if (boot !== previousBoot) {
        reasons.add('BOOT_CHANGE');
      }
    }
    previousDevice = device;
    previousBoot = boot;
  }
  return { hasGap: reasons.size > 0, reasons: [...reasons] };
}

/** Closed segments are every `.ndjson` file except the native writer's active file. */
export function selectClosedTrackSegmentFiles(
  files: readonly string[],
  activeSegmentFile: string | null | undefined,
): string[] {
  const active = activeSegmentFile ?? null;
  return [...new Set(files)]
    .filter((file) => file.endsWith(TRACK_POINTS_NDJSON_FILENAME_SUFFIX))
    .filter((file) => file !== active)
    .sort();
}

export function buildTrackUploadRequest(
  segment: PackedTrackSegment,
  expectedSegmentKeys: string[] | null | undefined,
): TrackUploadRequest {
  const body: TrackUploadRequest = {
    segment_key: segment.segmentKey,
    start_boot_id: segment.startBootId,
    start_elapsed_ms: segment.startElapsedMs,
    points_gzip_base64: segment.pointsGzipBase64,
  };
  if (expectedSegmentKeys !== null && expectedSegmentKeys !== undefined) {
    body.expected_segment_keys = [...expectedSegmentKeys];
  }
  return body;
}
