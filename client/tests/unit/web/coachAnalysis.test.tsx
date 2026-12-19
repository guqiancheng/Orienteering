import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import {
  ANALYSIS_SCOPE_OPTIONS,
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
import { SegmentReplayPanel } from '../../../src/web/analysis/SegmentReplayPanel';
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
  const segments: TrackSegmentDetail[] = [
    {
      id: 1,
      owner_type: 'RACE',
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
      uploaded_at: 1000,
      break_before: false,
      break_reason: null,
      points: [
        { lng_wgs84: 116.39, lat_wgs84: 39.9, elapsed_ms: 0 },
        { lng_wgs84: 116.391, lat_wgs84: 39.901, elapsed_ms: 5_000 },
      ],
    },
    {
      id: 2,
      owner_type: 'RACE',
      owner_id: 11,
      event_id: 9,
      segment_key: 'dev:2:1',
      segment_seq: 2,
      start_boot_id: 'boot-2',
      start_elapsed_ms: 0,
      content_sha256: 'b',
      point_count: 1,
      cleaned_point_count: 1,
      total_distance_m: 10,
      uploaded_at: 2000,
      break_before: true,
      break_reason: 'BOOT_CHANGE',
      points: [{ lng_wgs84: 116.392, lat_wgs84: 39.902, elapsed_ms: 0 }],
    },
  ];

  const response: TrackSegments = {
    owner_type: 'RACE',
    owner_id: 11,
    event_id: 9,
    track_status: 'PARTIAL',
    expected_track_segments: ['dev:1:1', 'dev:2:1', 'dev:3:1'],
    segments,
  };

  it('flattens ordered segments, marks boot gaps and lists missing expected keys', () => {
    const replay = buildReplayTrack(response);
    expect(replay.points).toHaveLength(3);
    expect(replay.gaps).toEqual([2]);
    expect(replay.missingKeys).toEqual(['dev:3:1']);
    expect(replay.uploadedKeys).toEqual(['dev:1:1', 'dev:2:1']);
    expect(replay.segmentCount).toBe(2);
    expect(replay.expectedCount).toBe(3);
    expect(replay.totalDistanceM).toBe(30);
    expect(replay.durationMs).toBe(5_000);

    const groups = groupReplaySegments(replay);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toHaveLength(2);
    expect(groups[1]).toHaveLength(1);
    expect(groups[1][0].gapBefore).toBe(true);
  });

  it('handles an empty response safely', () => {
    const replay = buildReplayTrack(null);
    expect(replay.points).toEqual([]);
    expect(replay.missingKeys).toEqual([]);
    expect(replay.durationMs).toBe(0);
    expect(groupReplaySegments(replay)).toEqual([]);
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
