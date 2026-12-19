import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import {
  ANALYSIS_SCOPE_OPTIONS,
  REPLAY_GAP_PAUSE_MS,
  advanceReplayTimeline,
  buildHeatmapCells,
  buildReplayTrack,
  createImageProjector,
  createSchematicFrame,
  describeRegistration,
  detourRatioTone,
  formatCoverageRatio,
  formatDetourRatio,
  formatLegInterval,
  formatPauseMs,
  formatReplayClock,
  formatRmsMeters,
  groupReplaySegments,
  heatmapCellQuad,
  normalizeAnalysisScope,
  previewKey,
  replayFrameAt,
  replayGapReasonLabel,
  wgs84ToGcj02,
  type Checkpoint,
  type EventAnalysis,
  type ImageRegistration,
  type TrackSegmentDetail,
  type TrackSegments,
} from '../../../src/web/analysis';
import { CoachAnalysisMap } from '../../../src/web/analysis/CoachAnalysisMap';
import { RegistrationPanel } from '../../../src/web/analysis/RegistrationPanel';
import { LegDetourTable } from '../../../src/web/analysis/LegDetourTable';
import { StopHotspotPanel } from '../../../src/web/analysis/StopHotspotPanel';
import { ReplayStage, SegmentReplayPanel } from '../../../src/web/analysis/SegmentReplayPanel';
import { CoachAnalysisPage } from '../../../src/web/pages/CoachAnalysisPage';
import { ArtifactPanel } from '../../../src/web/pages/ArtifactPanel';
import { WEB_ROUTES, eventCoachAnalysisPath } from '../../../src/web/paths';
import type { AdminEventDetail } from '../../../src/web/pages/adminApi';

const TOKEN_KEY = 'orienteering.admin.token.v1';

function stubBrowser(): void {
  const data = new Map<string, string>([[TOKEN_KEY, 'test-token']]);
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      location: { origin: 'http://192.0.2.10:15541', hostname: '192.0.2.10' },
      localStorage: {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => {
          data.set(key, String(value));
        },
        removeItem: (key: string) => {
          data.delete(key);
        },
      },
      sessionStorage: {
        getItem: () => null,
        setItem: () => undefined,
      },
    }),
  );
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  stubBrowser();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const CHECKPOINTS: Checkpoint[] = [
  {
    id: 1,
    event_id: 9,
    kind: 'START',
    seq: 0,
    lng_gcj02: 116.0,
    lat_gcj02: 39.0,
    code: null,
    image_marker: { x: 0.1, y: 0.9, label_dx_mm: 0, label_dy_mm: 0 },
    bound_survey_point_id: null,
  },
  {
    id: 2,
    event_id: 9,
    kind: 'CONTROL',
    seq: 1,
    lng_gcj02: 116.001,
    lat_gcj02: 39.0,
    code: 'A1',
    image_marker: { x: 0.9, y: 0.9, label_dx_mm: 0, label_dy_mm: 0 },
    bound_survey_point_id: null,
  },
  {
    id: 3,
    event_id: 9,
    kind: 'FINISH',
    seq: 2,
    lng_gcj02: 116.0,
    lat_gcj02: 39.001,
    code: null,
    image_marker: { x: 0.1, y: 0.1, label_dx_mm: 0, label_dy_mm: 0 },
    bound_survey_point_id: null,
  },
];

const IMAGE_EVENT = {
  map_mode: 'IMAGE' as const,
  image_meta: { width_px: 1000, height_px: 500 },
  checkpoints: CHECKPOINTS,
};

const AFFINE_REGISTRATION: ImageRegistration = {
  mode: 'AFFINE',
  point_count: 3,
  matrix: [
    [1, 0, 100],
    [0, -1, 200],
  ],
  rms_m: 0.8,
  rank: 3,
  condition_number: 12.5,
  coverage_ratio: 0.9,
};

const BASE_ANALYSIS: EventAnalysis = {
  event_id: 9,
  scope: 'RACE',
  generated_at: 1_700_000_000_000,
  cache_key: 'analysis:v1:9:RACE:10:2',
  entry_modes: ['MEMBER'],
  track_count: 1,
  segment_count: 2,
  point_count: 100,
  max_uploaded_at: 10,
  heatmap: {
    cols: 2,
    rows: 2,
    max_value: 4,
    values: [0, 2, 4, 0],
    bbox_gcj02: [116.39, 39.9, 116.4, 39.91],
  },
  registration: null,
  leg_detours: [
    {
      leg_index: 1,
      from_seq: 0,
      to_seq: 1,
      sample_count: 2,
      direct_distance_m: 100,
      avg_track_distance_m: 160,
      max_track_distance_m: 180,
      detour_ratio: 1.6,
    },
  ],
  stop_hotspots: [
    { lng_gcj02: 116.395, lat_gcj02: 39.905, count: 3, avg_pause_ms: 12_500 },
  ],
  previews: [
    {
      owner_type: 'RACE',
      owner_id: 11,
      segment_count: 2,
      point_count: 100,
      decimation_step: 1,
      points: [
        { lng_wgs84: 116.394, lat_wgs84: 39.904, elapsed_ms: 0 },
        { lng_wgs84: 116.396, lat_wgs84: 39.906, elapsed_ms: 1_000 },
      ],
    },
  ],
};

const ENDED_EVENT: AdminEventDetail = {
  id: 9,
  name: '教练分析测试赛',
  status: 'ENDED',
  join_code: 'ABC123',
  gps_radius_m: 20,
  map_mode: 'ONLINE',
  basemap_meta: null,
  image_meta: null,
  distance_style: null,
  total_distance_m: 1200,
  course_revision: 2,
  artifact_revision: 2,
  artifacts: {},
  state_version: 1,
  max_runners: 50,
  registered_count: 3,
  registration_cancelled_count: 0,
  occupied_count: 0,
  created_at: 0,
  published_at: 1,
  ended_at: 2,
  checkpoints: [],
};

describe('coach analysis routing helpers', () => {
  it('exposes the analysis route constant and builder', () => {
    expect(WEB_ROUTES.COACH_ANALYSIS).toBe('/events/:eventId/analysis');
    expect(eventCoachAnalysisPath(9)).toBe('/events/9/analysis');
  });

  it('normalizes the scope query with RACE as the fallback', () => {
    expect(normalizeAnalysisScope('TRAINING')).toBe('TRAINING');
    expect(normalizeAnalysisScope('COMPARE')).toBe('COMPARE');
    expect(normalizeAnalysisScope('race')).toBe('RACE');
    expect(normalizeAnalysisScope(null)).toBe('RACE');
    expect(normalizeAnalysisScope('SATELLITE')).toBe('RACE');
    expect(ANALYSIS_SCOPE_OPTIONS.map((option) => option.value)).toEqual([
      'RACE',
      'TRAINING',
      'COMPARE',
    ]);
  });
});

describe('registration summary and formatting', () => {
  it('describes ONLINE and DEGRADED modes without enabling overlays', () => {
    const online = describeRegistration('ONLINE', null);
    expect(online).toMatchObject({ mode: 'ONLINE', overlayEnabled: false, tone: 'neutral' });

    const degraded = describeRegistration('IMAGE', {
      mode: 'DEGRADED',
      point_count: 2,
      matrix: [],
      degraded_reason: 'INSUFFICIENT_CONTROL_POINTS',
    });
    expect(degraded).toMatchObject({
      mode: 'DEGRADED',
      label: '配准降级',
      overlayEnabled: false,
      tone: 'warning',
      degradedReason: 'INSUFFICIENT_CONTROL_POINTS',
    });
    expect(degraded.summary).toContain('少于 3 个');
    expect(degraded.detail).toContain('可用控制点 2 个');
  });

  it('reports precision, RMS and affine diagnostics', () => {
    const summary = describeRegistration('IMAGE', AFFINE_REGISTRATION);
    expect(summary).toMatchObject({
      mode: 'AFFINE',
      overlayEnabled: true,
      tone: 'success',
      label: '6 参数仿射变换',
    });
    expect(summary.summary).toContain('RMS 0.80 m');
    expect(summary.summary).toContain('精度良好');
    expect(summary.summary).toContain('条件数 12.50');
    expect(summary.detail).toContain('覆盖');

    const noisy = describeRegistration('IMAGE', {
      mode: 'SIMILARITY',
      point_count: 3,
      matrix: AFFINE_REGISTRATION.matrix,
      rms_m: 4.25,
    });
    expect(noisy).toMatchObject({ mode: 'SIMILARITY', tone: 'warning', overlayEnabled: true });
    expect(noisy.summary).toContain('误差偏高');

    const invalidMatrix = describeRegistration('IMAGE', {
      mode: 'AFFINE',
      point_count: 4,
      matrix: [[1, 0]],
      rms_m: 0.5,
    });
    expect(invalidMatrix.overlayEnabled).toBe(false);
    expect(invalidMatrix.tone).toBe('warning');
    expect(invalidMatrix.detail).toContain('变换矩阵不完整');

    const missing = describeRegistration('IMAGE', null);
    expect(missing).toMatchObject({ mode: 'DEGRADED', overlayEnabled: false });
  });

  it('formats ratios, pauses, distances and clocks', () => {
    expect(formatDetourRatio(1.6)).toBe('1.60×');
    expect(formatDetourRatio(null)).toBe('—');
    expect(detourRatioTone(1.6)).toBe('danger');
    expect(detourRatioTone(1.3)).toBe('warning');
    expect(detourRatioTone(1.05)).toBe('success');
    expect(detourRatioTone(null)).toBe('neutral');
    expect(formatPauseMs(12_500)).toBe('12.5 秒');
    expect(formatPauseMs(-1)).toBe('—');
    expect(formatRmsMeters(0.8)).toBe('0.80 m');
    expect(formatCoverageRatio(0.9)).toBe('90.0%');
    expect(formatReplayClock(65_500)).toBe('01:05.5');
    expect(formatReplayClock(null)).toBe('—');
    expect(formatLegInterval({ from_seq: 0, to_seq: 1 }, 2)).toBe('起点 → 第 1 点');
    expect(formatLegInterval({ from_seq: 2, to_seq: 3 }, 2)).toBe('第 2 点 → 终点');
  });
});

describe('heatmap grid projection', () => {
  it('keeps only positive cells with normalized intensity and row-major keys', () => {
    const cells = buildHeatmapCells(BASE_ANALYSIS.heatmap);
    expect(cells).toEqual([
      { key: '0-1', col: 1, row: 0, value: 2, intensity: 0.5 },
      { key: '1-0', col: 0, row: 1, value: 4, intensity: 1 },
    ]);
    expect(buildHeatmapCells(null)).toEqual([]);
    expect(
      buildHeatmapCells({ cols: 2, rows: 1, max_value: 0, values: [0, 0], bbox_gcj02: null }),
    ).toEqual([]);
  });

  it('projects cell quads north-up in the schematic frame', () => {
    const frame = createSchematicFrame([116, 39, 117, 40]);
    expect(frame).not.toBeNull();
    if (!frame) return;
    const south = frame.project(116.5, 39);
    const north = frame.project(116.5, 40);
    expect(north.y).toBeLessThan(south.y);
    expect(frame.width).toBeLessThan(frame.height);

    const quad = heatmapCellQuad(
      { cols: 2, rows: 2, max_value: 1, values: [0, 0, 0, 0], bbox_gcj02: [116, 39, 117, 40] },
      { col: 0, row: 1 },
      (lng, lat) => frame.project(lng, lat),
    );
    expect(quad).not.toBeNull();
    if (!quad) return;
    // 左上角单元格：西低东高，北侧 y 小于南侧 y。
    expect(quad[0].x).toBeLessThan(quad[1].x);
    expect(quad[3].y).toBeLessThan(quad[0].y);
    expect(heatmapCellQuad(
      { cols: 2, rows: 2, max_value: 1, values: [0], bbox_gcj02: null },
      { col: 0, row: 0 },
      (lng, lat) => frame.project(lng, lat),
    )).toBeNull();
  });
});

describe('WGS-84 to GCJ-02 and IMAGE pixel projector', () => {
  it('matches the backend GCJ-02 offset and leaves overseas points unchanged', () => {
    const [lng, lat] = wgs84ToGcj02(116.397428, 39.90923);
    expect(lng).toBeCloseTo(116.40367162595768, 6);
    expect(lat).toBeCloseTo(39.91063350638631, 6);
    expect(wgs84ToGcj02(2.3522, 48.8566)).toEqual([2.3522, 48.8566]);
  });

  it('maps GCJ-02 and WGS-84 track points through the 2x3 matrix around the control origin', () => {
    const projector = createImageProjector({
      registration: AFFINE_REGISTRATION,
      checkpoints: CHECKPOINTS,
      imageMeta: IMAGE_EVENT.image_meta,
    });
    expect(projector).not.toBeNull();
    if (!projector) return;
    expect(projector.viewWidth).toBe(1000);
    expect(projector.viewHeight).toBe(500);

    const originLng = (116 + 116.001 + 116) / 3;
    const originLat = (39 + 39 + 39.001) / 3;
    const originPixel = projector.toPixelGcj(originLng, originLat);
    expect(originPixel.x).toBeCloseTo(100, 6);
    expect(originPixel.y).toBeCloseTo(200, 6);

    const eastPixel = projector.toPixelGcj(originLng + 0.001, originLat);
    expect(eastPixel.x).toBeGreaterThan(originPixel.x + 80);
    expect(eastPixel.y).toBeCloseTo(originPixel.y, 3);

    const northPixel = projector.toPixelGcj(originLng, originLat + 0.001);
    expect(northPixel.y).toBeLessThan(originPixel.y - 90);

    const wgsPoint = projector.toPixelWgs84(116.399, 39.905);
    const gcj = wgs84ToGcj02(116.399, 39.905);
    const gcjPixel = projector.toPixelGcj(gcj[0], gcj[1]);
    expect(wgsPoint.x).toBeCloseTo(gcjPixel.x, 8);
    expect(wgsPoint.y).toBeCloseTo(gcjPixel.y, 8);
  });

  it('refuses to build a projector for degraded or invalid input', () => {
    expect(
      createImageProjector({
        registration: { mode: 'DEGRADED', point_count: 2, matrix: [] },
        checkpoints: CHECKPOINTS,
        imageMeta: IMAGE_EVENT.image_meta,
      }),
    ).toBeNull();
    expect(
      createImageProjector({
        registration: AFFINE_REGISTRATION,
        checkpoints: [],
        imageMeta: IMAGE_EVENT.image_meta,
      }),
    ).toBeNull();
    expect(
      createImageProjector({
        registration: AFFINE_REGISTRATION,
        checkpoints: CHECKPOINTS,
        imageMeta: null,
      }),
    ).toBeNull();
  });
});

describe('lazy replay track building', () => {
  function makeSegment(
    overrides: Partial<TrackSegmentDetail> & Pick<TrackSegmentDetail, 'id' | 'segment_key' | 'segment_seq'>,
  ): TrackSegmentDetail {
    return {
      owner_type: 'RACE',
      owner_id: 11,
      event_id: 9,
      start_boot_id: 'boot-1',
      start_elapsed_ms: 0,
      content_sha256: `sha-${overrides.id}`,
      point_count: overrides.points?.length ?? 0,
      cleaned_point_count: overrides.points?.length ?? 0,
      total_distance_m: 10,
      uploaded_at: 1_000,
      break_before: false,
      break_reason: null,
      ...overrides,
    };
  }

  const sameBootSegments: TrackSegmentDetail[] = [
    makeSegment({
      id: 1,
      segment_key: 'devA:1:1',
      segment_seq: 1,
      start_boot_id: 'boot-1',
      start_elapsed_ms: 100,
      total_distance_m: 20,
      points: [
        { lng_wgs84: 116.39, lat_wgs84: 39.9, elapsed_ms: 0 },
        { lng_wgs84: 116.391, lat_wgs84: 39.9, elapsed_ms: 1_000 },
        { lng_wgs84: 116.392, lat_wgs84: 39.9, elapsed_ms: 5_000 },
      ],
    }),
    makeSegment({
      id: 2,
      segment_key: 'devA:1:2',
      segment_seq: 2,
      start_boot_id: 'boot-1',
      start_elapsed_ms: 6_100,
      total_distance_m: 10,
      points: [
        { lng_wgs84: 116.393, lat_wgs84: 39.9, elapsed_ms: 0 },
        { lng_wgs84: 116.394, lat_wgs84: 39.9, elapsed_ms: 3_000 },
      ],
    }),
  ];

  const sameBootResponse: TrackSegments = {
    owner_type: 'RACE',
    owner_id: 11,
    event_id: 9,
    track_status: 'UPLOADED',
    expected_track_segments: ['devA:1:1', 'devA:1:2'],
    segments: sameBootSegments,
  };

  const crossBootSegments: TrackSegmentDetail[] = [
    makeSegment({
      id: 1,
      segment_key: 'dev:1:1',
      segment_seq: 1,
      start_boot_id: 'boot-1',
      start_elapsed_ms: 100,
      total_distance_m: 20,
      points: [
        { lng_wgs84: 116.39, lat_wgs84: 39.9, elapsed_ms: 0 },
        { lng_wgs84: 116.391, lat_wgs84: 39.901, elapsed_ms: 5_000 },
      ],
    }),
    makeSegment({
      id: 2,
      segment_key: 'dev:2:1',
      segment_seq: 2,
      start_boot_id: 'boot-2',
      start_elapsed_ms: 0,
      total_distance_m: 10,
      break_before: true,
      break_reason: 'BOOT_CHANGE',
      points: [
        { lng_wgs84: 116.392, lat_wgs84: 39.902, elapsed_ms: 0 },
        { lng_wgs84: 116.393, lat_wgs84: 39.902, elapsed_ms: 1_000 },
      ],
    }),
  ];

  const crossBootResponse: TrackSegments = {
    owner_type: 'RACE',
    owner_id: 11,
    event_id: 9,
    track_status: 'PARTIAL',
    expected_track_segments: ['dev:1:1', 'dev:2:1', 'dev:3:1'],
    segments: crossBootSegments,
  };

  it('builds a continuous absolute-time chain across segments in the same boot cycle', () => {
    const replay = buildReplayTrack(sameBootResponse);
    expect(replay.points).toHaveLength(5);
    expect(replay.points.map((point) => point.sourceAbsoluteMs)).toEqual([
      100, 1_100, 5_100, 6_100, 9_100,
    ]);
    expect(replay.points.map((point) => point.chainElapsedMs)).toEqual([
      0, 1_000, 5_000, 6_000, 9_000,
    ]);
    expect(replay.points.map((point) => point.timelineMs)).toEqual([
      0, 1_000, 5_000, 6_000, 9_000,
    ]);
    expect(replay.points.every((point) => point.chainIndex === 0)).toBe(true);
    expect(replay.points[3].gapBefore).toBe(false);
    expect(replay.gaps).toEqual([]);
    expect(replay.gapDetails).toEqual([]);
    expect(replay.chains).toHaveLength(1);
    expect(replay.durationMs).toBe(9_000);
    expect(replay.playbackDurationMs).toBe(9_000);
    expect(replay.missingKeys).toEqual([]);
    expect(replay.leadingMissingKeys).toEqual([]);
    expect(groupReplaySegments(replay)).toHaveLength(1);
    expect(replay.totalDistanceM).toBe(30);

    const secondSegmentStart = replayFrameAt(replay, 6_000);
    expect(secondSegmentStart).toMatchObject({
      pointIndex: 3,
      chainIndex: 0,
      chainElapsedMs: 6_000,
      inGap: false,
    });
    expect(formatReplayClock(secondSegmentStart?.chainElapsedMs ?? 0)).toBe('00:06.0');

    const midpoint = replayFrameAt(replay, 5_500);
    expect(midpoint).toMatchObject({
      pointIndex: 2,
      chainIndex: 0,
      chainElapsedMs: 5_500,
      inGap: false,
    });
    expect(midpoint?.lngWgs84).toBeCloseTo(116.3925, 6);
  });

  it('advances by real elapsed time for unequal sampling intervals and long stops', () => {
    const response: TrackSegments = {
      owner_type: 'RACE',
      owner_id: 11,
      event_id: 9,
      track_status: 'UPLOADED',
      expected_track_segments: ['devA:1:1'],
      segments: [
        makeSegment({
          id: 1,
          segment_key: 'devA:1:1',
          segment_seq: 1,
          start_elapsed_ms: 0,
          points: [
            { lng_wgs84: 116.39, lat_wgs84: 39.9, elapsed_ms: 0 },
            { lng_wgs84: 116.391, lat_wgs84: 39.9, elapsed_ms: 1_000 },
            { lng_wgs84: 116.392, lat_wgs84: 39.9, elapsed_ms: 2_000 },
            { lng_wgs84: 116.402, lat_wgs84: 39.9, elapsed_ms: 12_000 },
          ],
        }),
      ],
    };
    const replay = buildReplayTrack(response);
    expect(replay.durationMs).toBe(12_000);

    // 1500ms 位于 1000ms 与 2000ms 两点中间，按时间比例插值。
    const halfway = replayFrameAt(replay, 1_500);
    expect(halfway).toMatchObject({ pointIndex: 1, chainElapsedMs: 1_500, inGap: false });
    expect(halfway?.lngWgs84).toBeCloseTo(116.3915, 6);

    // 2500ms 距离上一采样点仅过去 500ms，仍应停留在 10 秒长区间的前 5%。
    const justAfterStopStart = replayFrameAt(replay, 2_500);
    expect(justAfterStopStart?.pointIndex).toBe(2);
    expect(justAfterStopStart?.lngWgs84).toBeCloseTo(116.3925, 6);
    expect(justAfterStopStart?.chainElapsedMs).toBeCloseTo(2_500, 6);

    // 7000ms 时 10 秒区间过了 50%，位置与计时一致。
    const middleOfLongSpan = replayFrameAt(replay, 7_000);
    expect(middleOfLongSpan?.chainElapsedMs).toBeCloseTo(7_000, 6);
    expect(middleOfLongSpan?.lngWgs84).toBeCloseTo(116.397, 6);

    const end = replayFrameAt(replay, 12_000);
    expect(end).toMatchObject({ pointIndex: 3, chainElapsedMs: 12_000, inGap: false });
  });

  it('interpolates dense >500 point tracks instead of skipping positions per tick', () => {
    const densePoints = Array.from({ length: 600 }, (_, index) => ({
      lng_wgs84: 116.39 + index * 0.00001,
      lat_wgs84: 39.9,
      elapsed_ms: index * 100,
    }));
    const replay = buildReplayTrack({
      owner_type: 'RACE',
      owner_id: 11,
      event_id: 9,
      track_status: 'UPLOADED',
      segments: [
        makeSegment({
          id: 1,
          segment_key: 'devA:1:1',
          segment_seq: 1,
          points: densePoints,
        }),
      ],
    });
    expect(replay.points).toHaveLength(600);
    const frame = replayFrameAt(replay, 555);
    expect(frame?.pointIndex).toBe(5);
    expect(frame?.chainElapsedMs).toBeCloseTo(555, 6);
    expect(frame?.lngWgs84).toBeCloseTo(116.39 + 5.55 * 0.00001, 9);
  });

  it('marks cross-boot gaps, holds the marker during the symbolic pause and resets the chain clock', () => {
    const replay = buildReplayTrack(crossBootResponse);
    expect(replay.points).toHaveLength(4);
    expect(replay.gaps).toEqual([2]);
    expect(replay.gapDetails).toEqual([
      {
        pointIndex: 2,
        segmentIndex: 1,
        reason: 'BOOT_CHANGE',
        missingKeys: [],
        timelineMs: 5_000 + REPLAY_GAP_PAUSE_MS,
      },
    ]);
    expect(replay.points.map((point) => point.chainIndex)).toEqual([0, 0, 1, 1]);
    expect(replay.points.map((point) => point.chainElapsedMs)).toEqual([0, 5_000, 0, 1_000]);
    expect(replay.points.map((point) => point.timelineMs)).toEqual([
      0,
      5_000,
      6_000,
      7_000,
    ]);
    expect(replay.points[2]).toMatchObject({
      gapBefore: true,
      gapReason: 'BOOT_CHANGE',
      missingKeysBefore: [],
      startBootId: 'boot-2',
    });
    expect(replay.chains).toHaveLength(2);
    expect(replay.chains[1]).toMatchObject({
      chainIndex: 1,
      gapReason: 'BOOT_CHANGE',
      durationMs: 1_000,
    });
    expect(replay.durationMs).toBe(6_000);
    expect(replay.playbackDurationMs).toBe(7_000);
    expect(replay.missingKeys).toEqual(['dev:3:1']);
    expect(replay.uploadedKeys).toEqual(['dev:1:1', 'dev:2:1']);
    expect(replay.segmentCount).toBe(2);
    expect(replay.expectedCount).toBe(3);
    expect(replay.totalDistanceM).toBe(30);

    const groups = groupReplaySegments(replay);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toHaveLength(2);
    expect(groups[1]).toHaveLength(2);
    expect(groups[1][0].gapBefore).toBe(true);

    const inGap = replayFrameAt(replay, 5_500);
    expect(inGap).toMatchObject({
      pointIndex: 1,
      chainIndex: 0,
      inGap: true,
      lngWgs84: 116.391,
    });
    expect(inGap?.upcomingGap).toMatchObject({
      reason: 'BOOT_CHANGE',
      missingKeys: [],
      timelineMs: 6_000,
    });

    const afterGap = replayFrameAt(replay, 6_000);
    expect(afterGap).toMatchObject({
      pointIndex: 2,
      chainIndex: 1,
      chainElapsedMs: 0,
      inGap: false,
    });
    expect(formatReplayClock(afterGap?.chainElapsedMs ?? 0)).toBe('00:00.0');
    const afterGapMid = replayFrameAt(replay, 6_500);
    expect(afterGapMid).toMatchObject({ pointIndex: 2, chainIndex: 1, chainElapsedMs: 500 });
    expect(afterGapMid?.lngWgs84).toBeCloseTo(116.3925, 6);
  });

  it('breaks the timeline when an expected segment is missing between uploaded segments', () => {
    const response: TrackSegments = {
      owner_type: 'RACE',
      owner_id: 11,
      event_id: 9,
      track_status: 'PARTIAL',
      expected_track_segments: ['devA:1:1', 'devA:1:2', 'devA:1:3'],
      segments: [
        makeSegment({
          id: 1,
          segment_key: 'devA:1:1',
          segment_seq: 1,
          start_boot_id: 'boot-1',
          start_elapsed_ms: 100,
          points: [
            { lng_wgs84: 116.39, lat_wgs84: 39.9, elapsed_ms: 0 },
            { lng_wgs84: 116.391, lat_wgs84: 39.9, elapsed_ms: 1_000 },
          ],
        }),
        makeSegment({
          id: 3,
          segment_key: 'devA:1:3',
          segment_seq: 2,
          start_boot_id: 'boot-1',
          start_elapsed_ms: 6_100,
          break_before: false,
          points: [
            { lng_wgs84: 116.393, lat_wgs84: 39.9, elapsed_ms: 0 },
            { lng_wgs84: 116.394, lat_wgs84: 39.9, elapsed_ms: 500 },
          ],
        }),
      ],
    };
    const replay = buildReplayTrack(response);
    expect(replay.missingKeys).toEqual(['devA:1:2']);
    expect(replay.points).toHaveLength(4);
    expect(replay.gaps).toEqual([2]);
    expect(replay.points[2]).toMatchObject({
      gapBefore: true,
      gapReason: 'MISSING_SEGMENT',
      missingKeysBefore: ['devA:1:2'],
      chainIndex: 1,
      chainElapsedMs: 0,
      timelineMs: 1_000 + REPLAY_GAP_PAUSE_MS,
    });
    expect(replay.gapDetails[0]).toMatchObject({
      reason: 'MISSING_SEGMENT',
      missingKeys: ['devA:1:2'],
    });
    expect(replay.chains).toHaveLength(2);
    expect(replay.durationMs).toBe(1_000 + 500);
    expect(groupReplaySegments(replay)).toHaveLength(2);

    const gapFrame = replayFrameAt(replay, 1_500);
    expect(gapFrame?.inGap).toBe(true);
    expect(gapFrame?.upcomingGap).toMatchObject({
      reason: 'MISSING_SEGMENT',
      missingKeys: ['devA:1:2'],
    });
  });

  it('detects defensive boot/device changes and leading missing keys', () => {
    const replay = buildReplayTrack({
      owner_type: 'RACE',
      owner_id: 11,
      event_id: 9,
      track_status: 'PARTIAL',
      expected_track_segments: ['devA:1:0', 'devA:1:1', 'devB:1:1'],
      segments: [
        makeSegment({
          id: 1,
          segment_key: 'devA:1:1',
          segment_seq: 1,
          start_boot_id: 'boot-1',
          start_elapsed_ms: 0,
          points: [{ lng_wgs84: 116.39, lat_wgs84: 39.9, elapsed_ms: 0 }],
        }),
        makeSegment({
          id: 2,
          segment_key: 'devB:1:1',
          segment_seq: 2,
          start_boot_id: 'boot-1',
          start_elapsed_ms: 1_000,
          break_before: false,
          points: [{ lng_wgs84: 116.391, lat_wgs84: 39.9, elapsed_ms: 0 }],
        }),
      ],
    });
    expect(replay.leadingMissingKeys).toEqual(['devA:1:0']);
    expect(replay.gapDetails[0]).toMatchObject({
      reason: 'DEVICE_CHANGE',
      missingKeys: [],
    });
    expect(replayGapReasonLabel('BOOT_CHANGE')).toBe('跨开机周期');
    expect(replayGapReasonLabel('DEVICE_CHANGE')).toBe('跨设备切换');
    expect(replayGapReasonLabel('MISSING_SEGMENT')).toBe('缺失分段');
    expect(replayGapReasonLabel(null)).toBe('断档');
  });

  it('advances the timeline by wall delta and speed and clamps at the end', () => {
    const replay = buildReplayTrack(sameBootResponse);
    expect(advanceReplayTimeline(replay, 0, 100, 1)).toEqual({
      timelineMs: 100,
      ended: false,
    });
    expect(advanceReplayTimeline(replay, 100, 100, 4)).toEqual({
      timelineMs: 500,
      ended: false,
    });
    expect(advanceReplayTimeline(replay, 8_900, 100, 1)).toEqual({
      timelineMs: 9_000,
      ended: true,
    });
    expect(advanceReplayTimeline(replay, 9_000, 100, 4)).toEqual({
      timelineMs: 9_000,
      ended: true,
    });
    expect(advanceReplayTimeline(replay, 500, -50, 4)).toEqual({
      timelineMs: 500,
      ended: false,
    });
    expect(advanceReplayTimeline(replay, 500, Number.NaN, 0)).toEqual({
      timelineMs: 500,
      ended: false,
    });
  });

  it('handles an empty response safely', () => {
    const replay = buildReplayTrack(null);
    expect(replay.points).toEqual([]);
    expect(replay.missingKeys).toEqual([]);
    expect(replay.leadingMissingKeys).toEqual([]);
    expect(replay.gapDetails).toEqual([]);
    expect(replay.chains).toEqual([]);
    expect(replay.durationMs).toBe(0);
    expect(replay.playbackDurationMs).toBe(0);
    expect(replayFrameAt(replay, 0)).toBeNull();
    expect(groupReplaySegments(replay)).toEqual([]);
    expect(advanceReplayTimeline(replay, 0, 100, 1)).toEqual({
      timelineMs: 0,
      ended: true,
    });
    expect(previewKey({ owner_type: 'TRAINING', owner_id: 4 })).toBe('TRAINING:4');
  });
});

describe('coach analysis components', () => {
  it('renders the ONLINE schematic map with heat cells, selected preview and hotspots', () => {
    const html = renderToStaticMarkup(
      <CoachAnalysisMap
        analysis={BASE_ANALYSIS}
        event={{ map_mode: 'ONLINE' }}
        imageUrl={null}
        selectedKey="RACE:11"
      />,
    );
    expect(html).toContain('data-map-mode="ONLINE"');
    expect(html).toContain('data-heatmap-cell="0-1"');
    expect(html).toContain('data-heatmap-cell="1-0"');
    expect(html).toContain('data-preview-key="RACE:11"');
    expect(html).toContain('#a626aa');
    expect(html).toContain('data-stop-hotspot="0"');
    expect(html).toContain('GCJ-02');
  });

  it('overlays IMAGE tracks through the pixel matrix', () => {
    const html = renderToStaticMarkup(
      <CoachAnalysisMap
        analysis={{ ...BASE_ANALYSIS, registration: AFFINE_REGISTRATION }}
        event={IMAGE_EVENT}
        imageUrl="blob:coach-image"
        selectedKey="RACE:11"
      />,
    );
    expect(html).toContain('data-map-mode="IMAGE"');
    expect(html).toContain('blob:coach-image');
    expect(html).toContain('data-preview-key="RACE:11"');
    expect(html).toContain('data-heatmap-cell="1-0"');
  });

  it('shows a degraded IMAGE notice without track overlays', () => {
    const html = renderToStaticMarkup(
      <CoachAnalysisMap
        analysis={{
          ...BASE_ANALYSIS,
          registration: {
            mode: 'DEGRADED',
            point_count: 2,
            matrix: [],
            degraded_reason: 'INSUFFICIENT_CONTROL_POINTS',
          },
        }}
        event={IMAGE_EVENT}
        imageUrl={null}
        selectedKey="RACE:11"
      />,
    );
    expect(html).toContain('data-map-mode="IMAGE-DEGRADED"');
    expect(html).toContain('analysis-degraded-notice');
    expect(html).toContain('少于 3 个');
    expect(html).not.toContain('data-preview-key');
  });

  it('renders registration diagnostics, detour ratios and stop hotspots', () => {
    const registrationHtml = renderToStaticMarkup(
      <RegistrationPanel mapMode="IMAGE" registration={AFFINE_REGISTRATION} />,
    );
    expect(registrationHtml).toContain('data-registration-mode="AFFINE"');
    expect(registrationHtml).toContain('RMS 0.80 m');
    expect(registrationHtml).toContain('90.0%');

    const detourHtml = renderToStaticMarkup(
      <LegDetourTable detours={BASE_ANALYSIS.leg_detours ?? []} controlCount={2} />,
    );
    expect(detourHtml).toContain('1.60×');
    expect(detourHtml).toContain('绕行偏高');
    expect(detourHtml).toContain('起点 → 第 1 点');
    expect(renderToStaticMarkup(<LegDetourTable detours={[]} controlCount={2} />)).toContain(
      '暂无分段绕行统计',
    );

    const hotspotHtml = renderToStaticMarkup(
      <StopHotspotPanel hotspots={BASE_ANALYSIS.stop_hotspots ?? []} />,
    );
    expect(hotspotHtml).toContain('116.395000');
    expect(hotspotHtml).toContain('12.5 秒');
    expect(renderToStaticMarkup(<StopHotspotPanel hotspots={[]} />)).toContain('暂无停顿热点');
  });

  it('keeps full segment replay lazy until the user clicks load', () => {
    const preview = BASE_ANALYSIS.previews?.[0];
    expect(preview).toBeDefined();
    if (!preview) return;
    const html = renderToStaticMarkup(<SegmentReplayPanel preview={preview} />);
    expect(html).toContain('data-testid="analysis-load-segments"');
    expect(html).toContain('加载完整分段回放');
    expect(html).not.toContain('analysis-replay-loaded');
    expect(renderToStaticMarkup(<SegmentReplayPanel preview={null} />)).toContain(
      '当前筛选下暂无可回放的轨迹预览',
    );
  });

  it('renders real-time replay clock, speed selector and gap notice in ReplayStage', () => {
    const segments = [
      {
        id: 1,
        owner_type: 'RACE' as const,
        owner_id: 11,
        event_id: 9,
        segment_key: 'dev:1:1',
        segment_seq: 1,
        start_boot_id: 'boot-1',
        start_elapsed_ms: 100,
        content_sha256: 'a',
        point_count: 2,
        cleaned_point_count: 2,
        total_distance_m: 20,
        uploaded_at: 1_000,
        break_before: false,
        break_reason: null,
        points: [
          { lng_wgs84: 116.39, lat_wgs84: 39.9, elapsed_ms: 0 },
          { lng_wgs84: 116.391, lat_wgs84: 39.9, elapsed_ms: 5_000 },
        ],
      },
      {
        id: 2,
        owner_type: 'RACE' as const,
        owner_id: 11,
        event_id: 9,
        segment_key: 'dev:2:1',
        segment_seq: 2,
        start_boot_id: 'boot-1',
        start_elapsed_ms: 6_100,
        content_sha256: 'b',
        point_count: 2,
        cleaned_point_count: 2,
        total_distance_m: 10,
        uploaded_at: 2_000,
        break_before: false,
        break_reason: null,
        points: [
          { lng_wgs84: 116.392, lat_wgs84: 39.9, elapsed_ms: 0 },
          { lng_wgs84: 116.393, lat_wgs84: 39.9, elapsed_ms: 1_000 },
        ],
      },
      {
        id: 3,
        owner_type: 'RACE' as const,
        owner_id: 11,
        event_id: 9,
        segment_key: 'dev:3:1',
        segment_seq: 3,
        start_boot_id: 'boot-2',
        start_elapsed_ms: 0,
        content_sha256: 'c',
        point_count: 1,
        cleaned_point_count: 1,
        total_distance_m: 5,
        uploaded_at: 3_000,
        break_before: true,
        break_reason: 'BOOT_CHANGE',
        points: [{ lng_wgs84: 116.394, lat_wgs84: 39.9, elapsed_ms: 0 }],
      },
    ];
    const segmentsResponse: TrackSegments = {
      owner_type: 'RACE',
      owner_id: 11,
      event_id: 9,
      track_status: 'UPLOADED',
      expected_track_segments: ['dev:1:1', 'dev:2:1', 'dev:3:1'],
      segments,
    };
    const replay = buildReplayTrack(segmentsResponse);
    const stageProps = {
      replay,
      playing: false,
      speed: 4 as const,
      onToggle: () => undefined,
      onReset: () => undefined,
      onSpeedChange: () => undefined,
      onScrub: () => undefined,
    };

    const html = renderToStaticMarkup(
      <ReplayStage {...stageProps} frame={replayFrameAt(replay, 6_000)} playbackMs={6_000} />,
    );
    expect(html).toContain('data-testid="analysis-replay-stage"');
    expect(html).toContain('data-testid="analysis-replay-marker"');
    expect(html).toContain('data-in-gap="false"');
    expect(html).toContain('区间计时 00:06.0');
    expect(html).toContain('连续区间 1/2');
    expect(html).toContain('data-testid="analysis-replay-speed"');
    expect(html).toContain('1×');
    expect(html).toContain('64×');
    expect(html).toContain('max="8000"');
    expect(html).not.toContain('analysis-replay-gap-notice');

    // 连续链末点为 7_000ms；断档示意停留区间为 7_000ms 之后 1 秒。
    const gapHtml = renderToStaticMarkup(
      <ReplayStage {...stageProps} frame={replayFrameAt(replay, 7_500)} playbackMs={7_500} />,
    );
    expect(gapHtml).toContain('analysis-replay-gap-notice');
    expect(gapHtml).toContain('跨开机周期');
    expect(gapHtml).toContain('断档示意停留');
    expect(gapHtml).toContain('data-in-gap="true"');
  });

  it('renders the coach analysis page shell with scope filters and active query scope', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/events/9/analysis?scope=TRAINING']}>
        <Routes>
          <Route path="/events/:eventId/analysis" element={<CoachAnalysisPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(html).toContain('教练分析台');
    expect(html).toContain('data-testid="analysis-scope-RACE"');
    expect(html).toContain('data-testid="analysis-scope-TRAINING"');
    expect(html).toContain('data-testid="analysis-scope-COMPARE"');
    const trainingIndex = html.indexOf('data-testid="analysis-scope-TRAINING"');
    const trainingTagStart = html.lastIndexOf('<button', trainingIndex);
    const trainingTagEnd = html.indexOf('>', trainingIndex);
    expect(html.slice(trainingTagStart, trainingTagEnd)).toContain('aria-pressed="true"');
  });

  it('exposes the poster heatmap option in ArtifactPanel', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/events/9']}>
        <ArtifactPanel event={ENDED_EVENT} onChanged={() => undefined} />
      </MemoryRouter>,
    );
    expect(html).toContain('data-testid="poster-panel"');
    expect(html).toContain('data-testid="poster-include-heatmap"');
    expect(html).toContain('战报长图含轨迹热力缩略图');
    expect(html).toContain('data-testid="poster-generate"');
  });
});
