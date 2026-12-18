import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  buildSegmentKey,
  buildTrackUploadRequest,
  bytesToBase64,
  collectTrackSegments,
  gzipBytes,
  gzipStoredBytes,
  normalizeWgs84TrackPoints,
  packTrackSegment,
  parseLastStopRecord,
  parseNativeTrackPoints,
  serializeTrackPointsNdjson,
} from '../../../src/mobile/race/trackSegments';

function ndjson(lines: object[]): string {
  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
}

const SAMPLE_LINES = [
  {
    bootId: 'boot-7',
    elapsedRealtimeNanos: 10_000_000_000,
    lng: 116.3,
    lat: 39.9,
    accuracy: 5.5,
    timestamp: 1_700_000_000_000,
  },
  {
    bootId: 'boot-7',
    elapsedRealtimeNanos: 10_001_500_000,
    lng: 116.3001,
    lat: 39.9,
    accuracy: 6,
    timestamp: 1_700_000_001_500,
  },
];

describe('trackSegments native NDJSON conversion (G18, G23)', () => {
  it('parses native NDJSON lines and skips corrupt or out-of-range samples', () => {
    const text = `${ndjson(SAMPLE_LINES)}not-json\n{"elapsedRealtimeNanos":1,"lng":999,"lat":39.9}\n`;
    const parsed = parseNativeTrackPoints(text);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      bootId: 'boot-7',
      lng: 116.3,
      lat: 39.9,
      accuracy: 5.5,
      timestamp: 1_700_000_000_000,
    });
  });

  it('converts to TrackPoint fields with relative elapsed_ms and stop-record base', () => {
    const parsed = parseNativeTrackPoints(ndjson(SAMPLE_LINES));
    const converted = normalizeWgs84TrackPoints(parsed, { startNanos: 9_999_000_000 });
    expect(converted.startElapsedMs).toBe(9_999);
    expect(converted.points).toEqual([
      {
        lng_wgs84: 116.3,
        lat_wgs84: 39.9,
        accuracy_m: 5.5,
        elapsed_ms: 1,
        captured_at_device: 1_700_000_000_000,
      },
      {
        lng_wgs84: 116.3001,
        lat_wgs84: 39.9,
        accuracy_m: 6,
        elapsed_ms: 3,
        captured_at_device: 1_700_000_001_500,
      },
    ]);
    const serialized = serializeTrackPointsNdjson(converted.points);
    const lines = serialized.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toMatchObject({ lng_wgs84: 116.3, elapsed_ms: 1 });
  });

  it('uses deterministic segment keys and packs gzip/base64 NDJSON bodies', async () => {
    expect(buildSegmentKey('dev-1', 'boot-7', 9999)).toBe('dev-1:boot-7:9999');
    expect(buildSegmentKey('dev-1', 'boot-7', 9999)).toBe(buildSegmentKey('dev-1', 'boot-7', 9999));

    const packed = await packTrackSegment({
      file: 'tracks/track-1.ndjson',
      text: ndjson(SAMPLE_LINES),
      deviceId: 'dev-1',
      lastStop: {
        segmentFile: 'tracks/track-1.ndjson',
        bootId: 'boot-7',
        startedElapsedRealtimeNanos: 9_999_000_000,
      },
    });
    expect(packed).not.toBeNull();
    if (!packed) {
      return;
    }
    expect(packed.segmentKey).toBe('dev-1:boot-7:9999');
    expect(packed.startBootId).toBe('boot-7');
    expect(packed.startElapsedMs).toBe(9999);
    expect(packed.pointCount).toBe(2);
    const compressed = Buffer.from(packed.pointsGzipBase64, 'base64');
    const raw = gunzipSync(compressed).toString('utf8');
    expect(raw.trim().split('\n')).toHaveLength(2);
    expect(JSON.parse(raw.trim().split('\n')[0])).toMatchObject({
      lng_wgs84: 116.3,
      elapsed_ms: 1,
    });

    const body = buildTrackUploadRequest(packed, ['dev-1:boot-7:9999']);
    expect(body).toMatchObject({
      segment_key: 'dev-1:boot-7:9999',
      start_boot_id: 'boot-7',
      start_elapsed_ms: 9999,
      expected_segment_keys: ['dev-1:boot-7:9999'],
    });
    expect(buildTrackUploadRequest(packed, null)).not.toHaveProperty('expected_segment_keys');
  });

  it('gzip helpers round-trip through zlib (CompressionStream + stored fallback)', async () => {
    const payload = new TextEncoder().encode('{"lng_wgs84":116.3}\n'.repeat(20));
    const viaStream = await gzipBytes(payload);
    expect(new Uint8Array(gunzipSync(viaStream))).toEqual(payload);
    const fallback = gzipStoredBytes(payload);
    expect(new Uint8Array(gunzipSync(fallback))).toEqual(payload);
    expect(bytesToBase64(viaStream)).toBe(Buffer.from(viaStream).toString('base64'));
  });

  it('collects segments from tracks files in stable order and skips empty files', async () => {
    const segments = await collectTrackSegments({
      deviceId: 'dev-1',
      files: ['tracks/b.ndjson', 'tracks/a.ndjson', 'tracks/empty.ndjson', 'tracks/last-stop.json'],
      readText: async (file) => {
        if (file === 'tracks/empty.ndjson') {
          return '';
        }
        return ndjson(SAMPLE_LINES);
      },
      readLastStop: async () =>
        JSON.stringify({
          segmentFile: 'tracks/a.ndjson',
          bootId: 'boot-7',
          startedElapsedRealtimeNanos: 9_999_000_000,
        }),
    });
    expect(segments.map((segment) => segment.file)).toEqual(['tracks/a.ndjson', 'tracks/b.ndjson']);
    expect(segments.every((segment) => segment.segmentKey.startsWith('dev-1:boot-7:'))).toBe(true);
    expect(parseLastStopRecord('{"segmentFile":"tracks/a.ndjson"}')?.segmentFile).toBe(
      'tracks/a.ndjson',
    );
    expect(parseLastStopRecord('garbage')).toBeNull();
  });
});

import {
  collectTrackSegmentsDetailed,
  detectTrackSegmentGaps,
  selectClosedTrackSegmentFiles,
} from '../../../src/mobile/race/trackSegments';

describe('trackSegments gaps, closed segments and read failures', () => {
  it('detects cross-boot and cross-device gaps in ordered segment keys', () => {
    expect(detectTrackSegmentGaps(['dev-a:boot-1:0', 'dev-a:boot-1:1000'])).toEqual({
      hasGap: false,
      reasons: [],
    });
    expect(detectTrackSegmentGaps(['dev-a:boot-1:0', 'dev-a:boot-2:0'])).toEqual({
      hasGap: true,
      reasons: ['BOOT_CHANGE'],
    });
    expect(
      detectTrackSegmentGaps(['dev-a:boot-1:0', 'dev-a:boot-1:1000', 'dev-b:boot-3:0']),
    ).toEqual({
      hasGap: true,
      reasons: ['DEVICE_CHANGE'],
    });
  });

  it('selects only published closed ndjson segments and excludes active files', () => {
    expect(
      selectClosedTrackSegmentFiles(
        [
          'tracks/b.ndjson',
          'tracks/a.ndjson',
          'tracks/c.ndjson.active',
          'tracks/last-stop.json',
        ],
        'tracks/b.ndjson',
      ),
    ).toEqual(['tracks/a.ndjson']);
    expect(
      selectClosedTrackSegmentFiles(['tracks/a.ndjson', 'tracks/b.ndjson.active'], null),
    ).toEqual(['tracks/a.ndjson']);
  });

  it('reports unreadable files and last-stop read failures without dropping readable segments', async () => {
    const result = await collectTrackSegmentsDetailed({
      deviceId: 'dev-1',
      files: ['tracks/a.ndjson', 'tracks/b.ndjson'],
      readText: async (file) => {
        if (file === 'tracks/a.ndjson') {
          throw new Error('io error');
        }
        return ndjson(SAMPLE_LINES);
      },
      readLastStop: async () => {
        throw new Error('stop record io');
      },
    });
    expect(result.segments.map((segment) => segment.file)).toEqual(['tracks/b.ndjson']);
    expect(result.failedFiles.map((failure) => failure.file)).toEqual(['tracks/a.ndjson']);
    expect(result.lastStopError).toBeInstanceOf(Error);
  });
});
