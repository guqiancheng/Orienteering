import type { ClockSnapshot } from '../native/clock';
import type {
  TrainingFinishRequest,
  TrainingPunchAttempt,
  TrainingPunchInput,
} from './types';

const SHA256_CONSTANTS = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
  0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
  0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
  0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
  0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
  0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
  0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

function rotateRight(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/** Pure UTF-8 SHA-256 so Android WebView does not depend on `crypto.subtle`. */
export function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLength = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);

  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
    0x5be0cd19,
  ]);
  const words = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      words[index] = view.getUint32(offset + index * 4, false);
    }
    for (let index = 16; index < 64; index += 1) {
      const w15 = words[index - 15];
      const w2 = words[index - 2];
      const s0 = rotateRight(w15, 7) ^ rotateRight(w15, 18) ^ (w15 >>> 3);
      const s1 = rotateRight(w2, 17) ^ rotateRight(w2, 19) ^ (w2 >>> 10);
      words[index] = (words[index - 16] + s0 + words[index - 7] + s1) >>> 0;
    }
    let a = hash[0];
    let b = hash[1];
    let c = hash[2];
    let d = hash[3];
    let e = hash[4];
    let f = hash[5];
    let g = hash[6];
    let h = hash[7];
    for (let index = 0; index < 64; index += 1) {
      const s1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_CONSTANTS[index] + words[index]) >>> 0;
      const s0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    hash[0] = (hash[0] + a) >>> 0;
    hash[1] = (hash[1] + b) >>> 0;
    hash[2] = (hash[2] + c) >>> 0;
    hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0;
    hash[5] = (hash[5] + f) >>> 0;
    hash[6] = (hash[6] + g) >>> 0;
    hash[7] = (hash[7] + h) >>> 0;
  }
  return Array.from(hash, (value) => value.toString(16).padStart(8, '0')).join('');
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalize(item)));
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item === undefined) continue;
      sorted[key] = canonicalize(item);
    }
    return sorted;
  }
  return value;
}

/** Canonical UTF-8 JSON: sorted keys, no whitespace, matching the server contract. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function toPunchInput(attempt: TrainingPunchAttempt): TrainingPunchInput {
  const punch: TrainingPunchInput = {
    seq: attempt.seq,
    attempt_seq: attempt.attemptSeq,
    captured_at_device: attempt.capturedAtDevice,
    captured_boot_id: attempt.capturedBootId,
    captured_elapsed_ms: attempt.capturedElapsedMs,
    is_mock_location: attempt.isMockLocation,
  };
  if (attempt.lngWgs84 !== null && attempt.latWgs84 !== null) {
    punch.lng_wgs84 = attempt.lngWgs84;
    punch.lat_wgs84 = attempt.latWgs84;
  }
  if (attempt.accuracyM !== null) {
    punch.accuracy_m = attempt.accuracyM;
  }
  if (attempt.gpsFixAgeMs !== null) {
    punch.gps_fix_age_ms = attempt.gpsFixAgeMs;
  }
  if (attempt.gpsProvider) {
    punch.gps_provider = attempt.gpsProvider;
  }
  return punch;
}

export interface BuildTrainingFinishRequestOptions {
  started: ClockSnapshot;
  finished: ClockSnapshot;
  attempts: readonly TrainingPunchAttempt[];
  expectedSegmentKeys: readonly string[] | null;
  sealPending: boolean;
}

export function buildTrainingFinishRequest(
  options: BuildTrainingFinishRequestOptions,
): TrainingFinishRequest {
  const body: Omit<TrainingFinishRequest, 'payload_sha256'> = {
    started_at_device: options.started.wallClockMs,
    started_boot_id: options.started.bootId,
    started_elapsed_ms: options.started.elapsedMs,
    finished_at_device: options.finished.wallClockMs,
    finished_boot_id: options.finished.bootId,
    finished_elapsed_ms: options.finished.elapsedMs,
    punches: [...options.attempts]
      .sort((left, right) => left.attemptSeq - right.attemptSeq)
      .map(toPunchInput),
  };
  if (options.sealPending) {
    // Let the later track PUT seal the manifest instead of freezing an unknown set.
    body.expected_segment_keys = [];
  } else if (options.expectedSegmentKeys !== null) {
    body.expected_segment_keys = [...options.expectedSegmentKeys];
  }
  const payload_sha256 = sha256Hex(canonicalJson(body));
  return { ...body, payload_sha256 };
}
