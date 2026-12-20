import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import {
  AthleteRecordDetailPage,
  PersonalTrackCanvas,
  RecordComparisonCard,
  RecordControlsTable,
  RecordReviewSection,
  computeDetourRatio,
  computeStopPoints,
  formatDurationDeltaMs,
  normalizeRecordKind,
  verifyMethodMeta,
} from '../../../src/web/pages/AthleteRecordDetailPage';
import {
  athleteRecordDetailPath,
  WEB_ROUTES,
} from '../../../src/web/paths';
import { WebRoutes } from '../../../src/web/routes';
import {
  buildReplayTrack,
  replayFrameAt,
  type TrackSegments,
} from '../../../src/web/analysis';
import type {
  AthleteRecordCheckpoint,
  AthleteRecordComparison,
  AthleteRecordControl,
  AthleteRecordReview,
  AthleteRunSummary,
} from '../../../src/web/pages/adminApi';

const TOKEN_KEY = 'orienteering.admin.token.v1';

function stubBrowser(): void {
  const data = new Map<string, string>([[TOKEN_KEY, 'test-token']]);
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      location: { origin: 'http://192.0.2.10:15533', hostname: '192.0.2.10' },
      localStorage: {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => {
          data.set(key, String(value));
        },
        removeItem: (key: string) => {
          data.delete(key);
        },
      },
    }),
  );
}

function makeSummary(
  overrides: Partial<AthleteRunSummary> & Pick<AthleteRunSummary, 'kind' | 'id'>,
): AthleteRunSummary {
  return {
    event_id: 9,
    event_name: '校园定向赛',
    event_status: 'ENDED',
    rule_version: 'LEGACY',
    entry_mode: 'MEMBER',
    group_name_snapshot: 'A组',
    outcome: null,
    phase: null,
    finish_type: null,
    training_status: null,
    duration_ms: null,
    effective_duration_ms: null,
    track_status: 'NONE',
    provisional: false,
    expired: false,
    ...overrides,
  };
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  stubBrowser();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('athlete record detail routes and helpers', () => {
  it('exposes the route constant and builder for both record kinds', () => {
    expect(WEB_ROUTES.ATHLETE_RECORD_DETAIL).toBe('/athletes/:athleteId/records/:kind/:recordId');
    expect(athleteRecordDetailPath(3, 'RACE', 7)).toBe('/athletes/3/records/RACE/7');
    expect(athleteRecordDetailPath(3, 'TRAINING', 8)).toBe('/athletes/3/records/TRAINING/8');
  });

  it('normalizes kind case-insensitively and rejects unknown kinds', () => {
    expect(normalizeRecordKind('RACE')).toBe('RACE');
    expect(normalizeRecordKind('race')).toBe('RACE');
    expect(normalizeRecordKind(' training ')).toBe('TRAINING');
    expect(normalizeRecordKind('other')).toBeNull();
    expect(normalizeRecordKind(null)).toBeNull();
  });

  it('mounts the record detail route for RACE and TRAINING segments', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/athletes/3/records/race/7']}>
        <WebRoutes elements={{ athleteRecordDetail: <p>record-route-mounted</p> }} />
      </MemoryRouter>,
    );
    expect(html).toContain('record-route-mounted');
  });

  it('renders the page shell with loading state at the record detail route', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/athletes/3/records/race/7']}>
        <Routes>
          <Route path="/athletes/:athleteId/records/:kind/:recordId" element={<AthleteRecordDetailPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(html).toContain('web-tactical');
    expect(html).toContain('队员单场复盘');
    expect(html).toContain('正在加载队员单场复盘...');
  });

  it('computes detour ratio and signed duration deltas', () => {
    expect(computeDetourRatio(2200, 2000)).toBeCloseTo(1.1, 5);
    expect(computeDetourRatio(null, 2000)).toBeNull();
    expect(computeDetourRatio(2200, 0)).toBeNull();
    expect(computeDetourRatio(Number.NaN, 2000)).toBeNull();
    expect(formatDurationDeltaMs(60_000)).toBe('+01:00.0');
    expect(formatDurationDeltaMs(-5_000)).toBe('-00:05.0');
    expect(formatDurationDeltaMs(0)).toBe('持平');
    expect(formatDurationDeltaMs(null)).toBe('—');
  });

  it('maps control verify methods to GPS / OCR / failed badges', () => {
    expect(
      verifyMethodMeta({
        seq: 1,
        passed: true,
        verify_method: 'GPS_PASS',
        gps_pass: true,
        ocr_pass: false,
      }),
    ).toMatchObject({ label: 'GPS', tone: 'success' });
    expect(
      verifyMethodMeta({
        seq: 2,
        passed: true,
        verify_method: 'OCR_PASS',
        gps_pass: false,
        ocr_pass: true,
      }),
    ).toMatchObject({ label: 'OCR' });
    expect(
      verifyMethodMeta({
        seq: 3,
        passed: false,
        verify_method: 'MISSED',
        gps_pass: false,
        ocr_pass: false,
      }),
    ).toMatchObject({ label: '未通过', tone: 'danger' });
  });
});

describe('athlete record detail sections', () => {
  it('renders race comparison metrics against champion, group and event averages', () => {
    const comparison: AthleteRecordComparison = {
      valid_finisher_count: 8,
      champion_duration_ms: 500_000,
      average_duration_ms: 620_000,
      group_average_duration_ms: 590_000,
      rank: 2,
    };
    const html = renderToStaticMarkup(
      <RecordComparisonCard
        kind="RACE"
        summary={makeSummary({
          kind: 'RACE',
          id: 1,
          outcome: 'VALID',
          effective_duration_ms: 560_000,
        })}
        comparison={comparison}
      />,
    );
    expect(html).toContain('data-testid="record-comparison-race"');
    expect(html).toContain('个人用时');
    expect(html).toContain('冠军用时');
    expect(html).toContain('+01:00.0');
    expect(html).toContain('同组均值');
    expect(html).toContain('全场均值');
    expect(html).toContain('有效完赛人数');
  });

  it('switches training comparison to the latest formal race or shows the empty hint', () => {
    const withRace = renderToStaticMarkup(
      <RecordComparisonCard
        kind="TRAINING"
        summary={makeSummary({
          kind: 'TRAINING',
          id: 2,
          training_status: 'SUBMITTED',
          outcome: 'VALID',
          effective_duration_ms: 420_000,
        })}
        comparison={{ latest_valid_race_duration_ms: 400_000, delta_ms: 20_000 }}
      />,
    );
    expect(withRace).toContain('data-testid="record-comparison-training"');
    expect(withRace).toContain('本次训练用时');
    expect(withRace).toContain('本人正式赛成绩');
    expect(withRace).toContain('00:20.0');
    expect(withRace).not.toContain('暂无正式赛对比');

    const withoutRace = renderToStaticMarkup(
      <RecordComparisonCard
        kind="TRAINING"
        summary={makeSummary({
          kind: 'TRAINING',
          id: 3,
          training_status: 'SUBMITTED',
          outcome: 'VALID',
          effective_duration_ms: 420_000,
        })}
        comparison={{}}
      />,
    );
    expect(withoutRace).toContain('data-testid="record-comparison-training-empty"');
    expect(withoutRace).toContain('暂无正式赛对比');
  });

  it('renders per-control rows with verify badges or a friendly empty state', () => {
    const controls: AthleteRecordControl[] = [
      {
        seq: 2,
        code: '32',
        passed: true,
        verify_method: 'OCR_PASS',
        captured_at_device: 1_700_000_120_000,
        captured_elapsed_ms: 120_000,
        leg_duration_ms: 60_000,
        distance_m: 150.4,
        gps_pass: false,
        ocr_pass: true,
      },
      {
        seq: 1,
        code: '31',
        passed: true,
        verify_method: 'GPS_PASS',
        captured_at_device: 1_700_000_060_000,
        captured_elapsed_ms: 60_000,
        leg_duration_ms: 60_000,
        distance_m: 142.6,
        gps_pass: true,
        ocr_pass: false,
      },
      {
        seq: 3,
        code: '33',
        passed: false,
        status: 'NOT_PASSED',
        failure_reason: 'NOT_PASSED',
        verify_method: 'MISSED',
        gps_pass: false,
        ocr_pass: false,
      },
    ];
    const html = renderToStaticMarkup(<RecordControlsTable controls={controls} />);
    expect(html).toContain('data-testid="record-controls-table"');
    expect(html).toContain('GPS 距离（m）');
    expect(html).toContain('>GPS<');
    expect(html).toContain('>OCR<');
    expect(html).toContain('>未通过<');
    expect(html).toContain('未通过');
    expect(html.indexOf('data-control-seq="1"')).toBeLessThan(html.indexOf('data-control-seq="2"'));
    expect(html).toContain('>143<');
    expect(html).toContain('>150<');

    const emptyHtml = renderToStaticMarkup(<RecordControlsTable controls={[]} />);
    expect(emptyHtml).toContain('data-testid="record-controls-empty"');
    expect(emptyHtml).toContain('该记录暂无逐点打卡明细');
  });

  it('shows review notes and poster preview/download only when poster is available', () => {
    const review: AthleteRecordReview = {
      clock_anomaly: true,
      clock_review_state: 'APPROVED',
      clock_review_note: '设备时钟偏移已核准',
      appeal_state: 'APPEALED',
      appeal_reason: '申请复核打卡时间',
      resolve_note: '已按核准用时更新',
      poster_available: true,
    };
    const availableHtml = renderToStaticMarkup(
      <RecordReviewSection
        kind="RACE"
        review={review}
        posterUrl="blob:poster-preview"
        posterBusy={false}
        posterError=""
        onPreviewPoster={() => undefined}
        onDownloadPoster={() => undefined}
      />,
    );
    expect(availableHtml).toContain('时钟异常');
    expect(availableHtml).toContain('核时：已核准');
    expect(availableHtml).toContain('申诉：申诉中');
    expect(availableHtml).toContain('设备时钟偏移已核准');
    expect(availableHtml).toContain('申请复核打卡时间');
    expect(availableHtml).toContain('已按核准用时更新');
    expect(availableHtml).toContain('data-testid="record-poster-preview"');
    expect(availableHtml).toContain('data-testid="record-poster-download"');
    expect(availableHtml).toContain('data-testid="record-poster-image"');
    expect(availableHtml).toContain('src="blob:poster-preview"');

    const unavailableHtml = renderToStaticMarkup(
      <RecordReviewSection
        kind="RACE"
        review={{
          clock_anomaly: false,
          clock_review_state: 'NONE',
          appeal_state: 'NONE',
          poster_available: false,
        }}
        posterUrl={null}
        posterBusy={false}
        posterError=""
        onPreviewPoster={() => undefined}
        onDownloadPoster={() => undefined}
      />,
    );
    expect(unavailableHtml).toContain('该记录无核时异常或申诉备注');
    expect(unavailableHtml).toContain('data-testid="record-poster-unavailable"');
    expect(unavailableHtml).not.toContain('record-poster-preview');

    const trainingHtml = renderToStaticMarkup(
      <RecordReviewSection
        kind="TRAINING"
        review={null}
        posterUrl={null}
        posterBusy={false}
        posterError=""
        onPreviewPoster={() => undefined}
        onDownloadPoster={() => undefined}
      />,
    );
    expect(trainingHtml).toContain('data-testid="record-review-empty"');
    expect(trainingHtml).toContain('训练记录无核时或申诉备注');
  });

  it('renders the personal track canvas with checkpoints, stops and replay marker', () => {
    const segments: TrackSegments = {
      owner_type: 'RACE',
      owner_id: 7,
      event_id: 9,
      track_status: 'UPLOADED',
      segments: [
        {
          id: 1,
          owner_type: 'RACE',
          owner_id: 7,
          event_id: 9,
          segment_key: 'devA:1:1',
          segment_seq: 1,
          start_boot_id: 'boot-1',
          start_elapsed_ms: 0,
          content_sha256: 'sha-1',
          point_count: 4,
          cleaned_point_count: 4,
          total_distance_m: 120,
          uploaded_at: 1_000,
          break_before: false,
          break_reason: null,
          points: [
            { lng_wgs84: 116.39, lat_wgs84: 39.9, elapsed_ms: 0 },
            { lng_wgs84: 116.39, lat_wgs84: 39.9, elapsed_ms: 4_000 },
            { lng_wgs84: 116.39, lat_wgs84: 39.9, elapsed_ms: 10_000 },
            { lng_wgs84: 116.395, lat_wgs84: 39.905, elapsed_ms: 30_000 },
          ],
        },
      ],
    };
    const replay = buildReplayTrack(segments);
    const stops = computeStopPoints(replay);
    expect(stops).toHaveLength(1);
    expect(stops[0].durationMs).toBe(10_000);
    expect(stops[0].pointCount).toBe(3);

    const checkpoints: AthleteRecordCheckpoint[] = [
      { kind: 'START', seq: 0, code: null, lng_gcj02: 116.395, lat_gcj02: 39.905 },
      { kind: 'CONTROL', seq: 1, code: '31', lng_gcj02: 116.400, lat_gcj02: 39.910 },
      { kind: 'FINISH', seq: 2, code: null, lng_gcj02: 116.405, lat_gcj02: 39.915 },
    ];
    const html = renderToStaticMarkup(
      <PersonalTrackCanvas
        replay={replay}
        frame={replayFrameAt(replay, 0)}
        checkpoints={checkpoints}
        stops={stops}
      />,
    );
    expect(html).toContain('data-testid="personal-track-canvas"');
    expect(html).toContain('<polyline');
    expect(html).toContain('stroke="#a626aa"');
    expect(html).toContain('data-checkpoint-kind="START"');
    expect(html).toContain('data-checkpoint-kind="CONTROL"');
    expect(html).toContain('data-checkpoint-kind="FINISH"');
    expect(html).toContain('data-stop-point="0"');
    expect(html).toContain('data-testid="personal-track-replay-marker"');
  });
});
