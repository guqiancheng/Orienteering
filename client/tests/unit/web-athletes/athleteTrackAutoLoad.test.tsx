import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  RecordTrackSection,
  computeStopPoints,
  computeTrackPaceProfile,
  requestTrackSegments,
  shouldAutoLoadRecordTrack,
} from '../../../src/web/pages/AthleteRecordDetailPage';
import { getTrackSegments } from '../../../src/web/pages/adminApi';
import type {
  AthleteRecordDetail,
  AthleteRunSummary,
  TrackSegments,
} from '../../../src/web/pages/adminApi';
import { buildReplayTrack, replayFrameAt } from '../../../src/web/analysis';

vi.mock('../../../src/web/pages/adminApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/web/pages/adminApi')>();
  return { ...actual, getTrackSegments: vi.fn() };
});

const getTrackSegmentsMock = vi.mocked(getTrackSegments);

const TRACK_SEGMENTS: TrackSegments = {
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
      point_count: 3,
      cleaned_point_count: 3,
      total_distance_m: 120,
      uploaded_at: 1_000,
      break_before: false,
      break_reason: null,
      points: [
        { lng_wgs84: 116.39, lat_wgs84: 39.9, elapsed_ms: 0 },
        { lng_wgs84: 116.392, lat_wgs84: 39.902, elapsed_ms: 4_000 },
        { lng_wgs84: 116.395, lat_wgs84: 39.905, elapsed_ms: 30_000 },
      ],
    },
  ],
};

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

function makeDetail(trackStatus: AthleteRunSummary['track_status']): AthleteRecordDetail {
  return {
    athlete: {
      id: 3,
      member_code: 'M003',
      name: '队员丙',
      group_name: 'A组',
      is_active: true,
    },
    summary: makeSummary({ kind: 'RACE', id: 7, track_status: trackStatus }),
    event: {
      id: 9,
      name: '校园定向赛',
      status: 'ENDED',
      map_mode: 'ONLINE',
      rule_version: 'LEGACY',
      total_distance_m: 1_200,
      gps_radius_m: 30,
      checkpoints: [],
    },
    controls: [],
    comparison: {},
    review: null,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderTrackSection(overrides: Partial<Parameters<typeof RecordTrackSection>[0]>) {
  const replay = buildReplayTrack(null);
  return renderToStaticMarkup(
    <RecordTrackSection
      trackStatus="UPLOADED"
      trackLoaded={false}
      trackLoading={false}
      trackError=""
      replay={replay}
      frame={replayFrameAt(replay, 0)}
      checkpoints={[]}
      stops={computeStopPoints(replay)}
      paceProfile={computeTrackPaceProfile(replay)}
      playing={false}
      speed={4}
      playbackMs={0}
      onLoadTrack={() => undefined}
      onTogglePlayback={() => undefined}
      onResetPlayback={() => undefined}
      onSpeedChange={() => undefined}
      onScrubPlayback={() => undefined}
      {...overrides}
    />,
  );
}

beforeEach(() => {
  getTrackSegmentsMock.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('athlete record track auto-load gating', () => {
  it('auto loads when the record detail has a track and the same record has not requested yet', () => {
    const detail = makeDetail('UPLOADED');
    expect(shouldAutoLoadRecordTrack(detail, 3, 'RACE', 7, null)).toBe(true);
    expect(shouldAutoLoadRecordTrack(makeDetail('PARTIAL'), 3, 'RACE', 7, null)).toBe(true);
    expect(shouldAutoLoadRecordTrack(makeDetail('FAILED'), 3, 'RACE', 7, null)).toBe(true);
    // 同一记录已自动请求过时不重复触发
    expect(shouldAutoLoadRecordTrack(detail, 3, 'RACE', 7, '3:RACE:7')).toBe(false);
  });

  it('does not request when track_status is NONE or the detail does not match current params', () => {
    expect(shouldAutoLoadRecordTrack(makeDetail('NONE'), 3, 'RACE', 7, null)).toBe(false);
    expect(shouldAutoLoadRecordTrack(null, 3, 'RACE', 7, null)).toBe(false);
    // 切换记录后旧详情尚未被清空时，不得按新参数发起请求
    expect(shouldAutoLoadRecordTrack(makeDetail('UPLOADED'), 4, 'RACE', 7, null)).toBe(false);
    expect(shouldAutoLoadRecordTrack(makeDetail('UPLOADED'), 3, 'TRAINING', 7, null)).toBe(false);
    expect(shouldAutoLoadRecordTrack(makeDetail('UPLOADED'), 3, 'RACE', 8, null)).toBe(false);
    expect(shouldAutoLoadRecordTrack(makeDetail('UPLOADED'), null, 'RACE', 7, null)).toBe(false);
  });

  it('requests track segments once detail is eligible and reports start/success/settled', async () => {
    const detail = makeDetail('UPLOADED');
    const pending = deferred<TrackSegments>();
    getTrackSegmentsMock.mockReturnValueOnce(pending.promise);
    const events: string[] = [];
    let loaded: TrackSegments | null = null;
    const requestIdRef = { current: 0 };

    if (!shouldAutoLoadRecordTrack(detail, 3, 'RACE', 7, null)) {
      throw new Error('eligible detail should auto load');
    }
    const task = requestTrackSegments(requestIdRef, 'RACE', 7, {
      onStart: () => events.push('start'),
      onSuccess: (segments) => {
        loaded = segments;
        events.push('success');
      },
      onError: () => events.push('error'),
      onSettled: () => events.push('settled'),
    });

    expect(getTrackSegmentsMock).toHaveBeenCalledTimes(1);
    expect(getTrackSegmentsMock).toHaveBeenCalledWith('RACE', 7);
    expect(requestIdRef.current).toBe(1);
    expect(events).toEqual(['start']);

    pending.resolve(TRACK_SEGMENTS);
    await task;
    expect(loaded).toEqual(TRACK_SEGMENTS);
    expect(events).toEqual(['start', 'success', 'settled']);
  });

  it('keeps the error path and allows a manual retry to succeed', async () => {
    const requestIdRef = { current: 0 };
    const events: string[] = [];
    getTrackSegmentsMock.mockRejectedValueOnce(new Error('网络断开'));

    await requestTrackSegments(requestIdRef, 'RACE', 7, {
      onStart: () => events.push('start'),
      onSuccess: () => events.push('success'),
      onError: (error) => events.push(`error:${(error as Error).message}`),
      onSettled: () => events.push('settled'),
    });

    expect(events).toEqual(['start', 'error:网络断开', 'settled']);
    expect(requestIdRef.current).toBe(1);

    const retried = deferred<TrackSegments>();
    getTrackSegmentsMock.mockReturnValueOnce(retried.promise);
    const retryTask = requestTrackSegments(requestIdRef, 'RACE', 7, {
      onStart: () => events.push('start-2'),
      onSuccess: () => events.push('success-2'),
      onError: () => events.push('error-2'),
      onSettled: () => events.push('settled-2'),
    });
    retried.resolve(TRACK_SEGMENTS);
    await retryTask;

    expect(events).toEqual([
      'start',
      'error:网络断开',
      'settled',
      'start-2',
      'success-2',
      'settled-2',
    ]);
    expect(requestIdRef.current).toBe(2);
  });

  it('ignores stale responses after switching records so old results cannot overwrite new state', async () => {
    const requestIdRef = { current: 0 };
    const events: string[] = [];
    const first = deferred<TrackSegments>();
    const second = deferred<TrackSegments>();
    getTrackSegmentsMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const firstTask = requestTrackSegments(requestIdRef, 'RACE', 7, {
      onStart: () => events.push('first-start'),
      onSuccess: () => events.push('first-success'),
      onError: () => events.push('first-error'),
      onSettled: () => events.push('first-settled'),
    });
    // 模拟切换记录时的重置：旧请求失效
    requestIdRef.current += 1;
    const secondTask = requestTrackSegments(requestIdRef, 'TRAINING', 8, {
      onStart: () => events.push('second-start'),
      onSuccess: () => events.push('second-success'),
      onError: () => events.push('second-error'),
      onSettled: () => events.push('second-settled'),
    });

    first.resolve(TRACK_SEGMENTS);
    await firstTask;
    expect(events).toEqual(['first-start', 'second-start']);
    expect(requestIdRef.current).toBe(3);

    second.resolve(TRACK_SEGMENTS);
    await secondTask;
    expect(events).toEqual(['first-start', 'second-start', 'second-success', 'second-settled']);
  });
});

describe('athlete record track section states', () => {
  it('shows a clear loading state while auto-loading and updates the lazy-load copy', () => {
    const html = renderTrackSection({ trackLoading: true });
    expect(html).toContain('data-testid="record-track-loading"');
    expect(html).toContain('正在加载个人轨迹分段…');
    expect(html).toContain('打开复盘页自动加载完整轨迹分段');
    expect(html).not.toContain('按需懒加载');
    expect(html).not.toContain('record-load-track');
  });

  it('keeps the error message and retry button when loading fails', () => {
    const html = renderTrackSection({ trackError: '请求超时' });
    expect(html).toContain('data-testid="record-track-error"');
    expect(html).toContain('轨迹加载失败：请求超时');
    expect(html).toContain('data-testid="record-load-track"');
    expect(html).toContain('重试加载个人轨迹');
    expect(html).not.toContain('record-track-loading');
  });

  it('shows the empty hint without request buttons when track_status is NONE', () => {
    const html = renderTrackSection({ trackStatus: 'NONE' });
    expect(html).toContain('data-testid="record-track-empty"');
    expect(html).toContain('该记录暂无个人轨迹（尚未上传或已删除）。');
    expect(html).not.toContain('record-load-track');
    expect(html).not.toContain('record-track-reload');
  });

  it('renders the loaded track with the reload button', () => {
    const replay = buildReplayTrack(TRACK_SEGMENTS);
    const html = renderTrackSection({
      trackLoaded: true,
      replay,
      frame: replayFrameAt(replay, 0),
      stops: computeStopPoints(replay),
      paceProfile: computeTrackPaceProfile(replay),
    });
    expect(html).toContain('data-testid="record-track-reload"');
    expect(html).toContain('重新加载个人轨迹');
    expect(html).toContain('data-testid="personal-track-canvas"');
    expect(html).not.toContain('record-track-empty');
    expect(html).not.toContain('record-track-loading');
  });
});
