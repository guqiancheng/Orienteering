import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';

const prefs = vi.hoisted(() => ({ map: new Map<string, string>() }));

vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: async ({ key }: { key: string }) => ({ value: prefs.map.get(key) ?? null }),
    set: async ({ key, value }: { key: string; value: string }) => {
      prefs.map.set(key, value);
    },
    remove: async ({ key }: { key: string }) => {
      prefs.map.delete(key);
    },
  },
}));

import TrainingCoursesPage from '../../../src/mobile/pages/TrainingCoursesPage';
import TrainingRunPage from '../../../src/mobile/pages/TrainingRunPage';
import TrainingUploadPage from '../../../src/mobile/pages/TrainingUploadPage';
import TrainingResultPage from '../../../src/mobile/pages/TrainingResultPage';
import AthleteHubPage from '../../../src/mobile/pages/AthleteHubPage';
import type { AthleteSession } from '../../../src/mobile/session/athleteSession';
import {
  applyTrainingFinishResponse,
  applyTrainingSeal,
  createTrainingStateFromPrepare,
  ensureTrainingFinishRequest,
  finishTrainingLocally,
  recordTrainingPunch,
  startTrainingRun,
  type TrainingCourseItem,
  type TrainingState,
} from '../../../src/mobile/training';

const T0 = 1_700_000_000_000;

const SESSION: AthleteSession = {
  token: 'tok-a1',
  expiresAt: 9_999_999_999_999,
  serverInstanceId: 'srv-a',
  serverBaseUrl: '',
  athlete: {
    id: 1,
    member_code: 'A001',
    name: '李明',
    group_name: 'A组',
    is_active: true,
    created_at: 1,
    updated_at: 2,
  },
  savedAt: 1_000,
};

const COURSE: TrainingCourseItem = {
  event_id: 7,
  name: '秋季校园赛',
  status: 'ENDED',
  rule_version: 'RETAKE_V2',
  control_count: 2,
  total_distance_m: 1200,
  ended_at: T0 - 60_000,
  allow_post_event_training: true,
};

function runningState(): TrainingState {
  let state = createTrainingStateFromPrepare({
    prepared: {
      training_run_id: 101,
      event_id: 7,
      event_name: '秋季校园赛',
      athlete_id: 1,
      status: 'IN_PROGRESS',
      rule_version: 'RETAKE_V2',
      control_count: 2,
      total_distance_m: 1200,
      group_name_snapshot: 'A组',
      prepared_at: T0,
      expires_at: T0 + 72 * 3600 * 1000,
      training_upload_token: 'upload-token-101',
      replayed: false,
    },
    identity: { serverInstanceId: 'srv-a', serverBaseUrl: '', athleteId: 1 },
    clientTrainingId: 'client-1',
    deviceId: 'dev-1',
    nowMs: T0,
  });
  state = startTrainingRun(state, {
    bootId: 'boot-a',
    elapsedMs: 1_000,
    wallClockMs: T0 + 1_000,
  });
  return state;
}

function uploadState(): TrainingState {
  let state = runningState();
  state = recordTrainingPunch(state, {
    seq: 1,
    snapshot: { bootId: 'boot-a', elapsedMs: 12_000, wallClockMs: T0 + 12_000 },
    gps: {
      lngWgs84: 116.3,
      latWgs84: 39.9,
      accuracyM: 6,
      gpsFixAgeMs: 400,
      gpsProvider: 'gps',
      isMockLocation: false,
    },
    nowMs: T0 + 12_000,
  });
  state = finishTrainingLocally(
    state,
    { bootId: 'boot-a', elapsedMs: 61_000, wallClockMs: T0 + 61_000 },
    T0 + 61_000,
  );
  state = applyTrainingSeal(
    state,
    {
      files: ['tracks/a.ndjson'],
      keys: ['dev-1:boot-a:1000'],
      sealPending: false,
      sealError: null,
      unpublishedFiles: [],
    },
    T0 + 61_100,
  );
  return ensureTrainingFinishRequest(state, T0 + 61_200);
}

function resultState(): TrainingState {
  const state = uploadState();
  const withFinish = applyTrainingFinishResponse(
    state,
    {
      training_run_id: 101,
      event_id: 7,
      event_name: '秋季校园赛',
      control_count: 2,
      athlete_id: 1,
      client_training_id: 'client-1',
      status: 'SUBMITTED',
      rule_version: 'RETAKE_V2',
      payload_sha256: state.finishRequest?.payload_sha256 ?? null,
      duration_ms: 60_000,
      clock_anomaly: false,
      outcome: 'INVALID',
      track_status: 'UPLOADED',
      expected_track_segments: ['dev-1:boot-a:1000'],
      prepared_at: T0,
      expires_at: T0 + 72 * 3600 * 1000,
      finished_received_at: T0 + 61_500,
      punch_detail: [
        { seq: 1, expected_code: '31', passed: true, failure_reason: null, attempts: [] },
        { seq: 2, expected_code: '32', passed: false, failure_reason: 'MISSING', attempts: [] },
      ],
      deduplicated: false,
    },
    T0 + 61_500,
  );
  return {
    ...withFinish,
    pendingTrackFiles: [],
    pendingTrackCleanupFiles: [],
    trackSealPending: false,
    phase: 'result',
    trackUploadComplete: true,
    trackUploadStatus: 'complete',
  };
}

function render(node: ReactNode, path: string): string {
  return renderToStaticMarkup(<MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>);
}

beforeEach(() => {
  prefs.map.clear();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('training pages render contracts', () => {
  it('renders ended training courses without any map image or camera action', () => {
    const html = render(
      <TrainingCoursesPage
        initialSession={SESSION}
        initialCourses={[COURSE]}
        initialActiveTraining={null}
        now={() => T0}
      />,
      '/training/courses',
    );
    expect(html).toContain('赛后复用训练');
    expect(html).toContain('秋季校园赛');
    expect(html).toContain('纯纸质图训练');
    expect(html).toContain('开始训练');
    expect(html).toContain('72 小时');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('src=');
    expect(html).not.toContain('拍照打卡');
  });

  it('offers resume entry for an in-progress local training course', () => {
    const html = render(
      <TrainingCoursesPage
        initialSession={SESSION}
        initialCourses={[COURSE]}
        initialActiveTraining={runningState()}
        now={() => T0 + 5_000}
      />,
      '/training/courses',
    );
    expect(html).toContain('本机进行中');
    expect(html).toContain('继续上次训练');
    expect(html).not.toContain('<img');
  });

  it('renders pure-paper GPS punch page with zero map image, camera or OCR affordance', () => {
    const state = runningState();
    const html = render(
      <TrainingRunPage initialState={state} now={() => T0 + 5_000} />,
      '/training/run',
    );
    expect(html).toContain('纯纸质图训练');
    expect(html).toContain('GPS 打卡');
    expect(html).toContain('第 1 点');
    expect(html).toContain('完成训练并停表');
    expect(html).toContain('不展示电子底图');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('拍照打卡');
    expect(html).not.toContain('重拍');
  });

  it('renders upload progress with both idempotent submission steps', () => {
    const html = render(
      <TrainingUploadPage initialState={uploadState()} now={() => T0 + 62_000} />,
      '/training/upload',
    );
    expect(html).toContain('提交训练记录');
    expect(html).toContain('第 1 步 · 提交成绩与 GPS 打卡');
    expect(html).toContain('第 2 步 · 上传分段轨迹');
    expect(html).toContain('立即重试提交');
    expect(html).toContain('幂等');
  });

  it('renders window-closed cleanup action instead of auto navigation when cleanup is pending', () => {
    const state = uploadState();
    const html = render(
      <TrainingUploadPage
        initialState={{ ...state, trackUploadStatus: 'window_closed' }}
        now={() => T0 + 62_000}
      />,
      '/training/upload',
    );
    expect(html).toContain('超过 72 小时提交窗口');
    expect(html).toContain('清理本机并返回队员主页');
  });

  it('renders training result, per-control verdicts and poster action', () => {
    const html = render(
      <TrainingResultPage
        initialState={resultState()}
        initialSession={SESSION}
        now={() => T0 + 63_000}
      />,
      '/training/result',
    );
    expect(html).toContain('训练结果');
    expect(html).toContain('训练无效');
    expect(html).toContain('逐点判定');
    expect(html).toContain('第 1 点');
    expect(html).toContain('缺件');
    expect(html).toContain('生成个人训练战报');
    expect(html).toContain('无电子底图展示、无拍照、无 OCR、无原片写入');
    expect(html).not.toContain('<img');
  });

  it('keeps a completed training result visible when the athlete login has expired', () => {
    const html = render(
      <TrainingResultPage
        initialState={resultState()}
        initialSession={null}
        now={() => T0 + 13 * 3600 * 1000}
      />,
      '/training/result',
    );
    expect(html).toContain('训练结果');
    expect(html).toContain('第 1 点');
    expect(html).toContain('队员登录已过期或已退出');
    expect(html).toContain('返回队员主页并清理本机');
  });

  it('exposes training library entry on the athlete hub', () => {
    const html = render(
      <AthleteHubPage
        initialSession={SESSION}
        initialCache={{ serverInstanceId: 'srv-a', athleteId: 1, syncedAt: T0, items: [] }}
        initialActiveCredentials={null}
      />,
      '/hub',
    );
    expect(html).toContain('训练库');
  });
});
