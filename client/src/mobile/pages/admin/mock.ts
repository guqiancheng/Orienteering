import { ApiClientError } from '../../../shared/api/client';
import type { components } from '../../../shared/api/schema';

type EventAdminSessionResponse = components['schemas']['EventAdminSessionResponse'];
type EventByCodeResponse = components['schemas']['EventByCodeResponse'];
type EventMonitorResponse = components['schemas']['EventMonitorResponse'];
type TelemetrySummary = components['schemas']['TelemetrySummary'];
type MonitorRunnerItem = components['schemas']['MonitorRunnerItem'];
type ClockReviewsListResponse = components['schemas']['ClockReviewsListResponse'];
type ClockReviewItem = components['schemas']['ClockReviewItem'];
type ClockReviewDecisionRequest = components['schemas']['ClockReviewDecisionRequest'];
type ClockReviewDecisionResponse = components['schemas']['ClockReviewDecisionResponse'];
type AppealsListResponse = components['schemas']['AppealsListResponse'];
type AppealSummaryItem = components['schemas']['AppealSummaryItem'];
type ResolveAppealRequest = components['schemas']['ResolveAppealRequest'];
type ResolveAppealResponse = components['schemas']['ResolveAppealResponse'];
type RunReviewResponse = components['schemas']['RunReviewResponse'];
type ReviewAttemptDetail = components['schemas']['ReviewAttemptDetail'];
type ControlResultItem = components['schemas']['ControlResultItem'];
type AttemptSummary = components['schemas']['AttemptSummary'];
type RunOcrRerunResponse = components['schemas']['RunOcrRerunResponse'];
type IssueTakeoverCodeResponse = components['schemas']['IssueTakeoverCodeResponse'];
type EndEventPreviewResponse = components['schemas']['EndEventPreviewResponse'];
type EndPreviewRunner = components['schemas']['EndPreviewRunner'];
type EndEventRequest = components['schemas']['EndEventRequest'];
type EndEventResponse = components['schemas']['EndEventResponse'];
type LeaderboardResponse = components['schemas']['LeaderboardResponse'];
type LeaderboardEntry = components['schemas']['LeaderboardEntry'];

type RunPhase = components['schemas']['RunPhase'];
type UploadState = components['schemas']['UploadState'];
type RunOutcome = components['schemas']['RunOutcome'];
type AppealState = components['schemas']['AppealState'];
type ClockReviewState = components['schemas']['ClockReviewState'];
type FinishType = components['schemas']['FinishType'];
type OcrStatus = components['schemas']['OcrStatus'];
type EventStatus = components['schemas']['EventStatus'];

/**
 * M4-1 后端尚未合入时的 App 管理员演示数据层。
 * 仅在 VITE_ADMIN_API_MOCK=true 时启用；数据与响应严格按冻结的 schema.d.ts 构造，
 * 不新增字段、不模拟契约之外的成功状态。演示结果不能作为端到端联调通过依据。
 */

const MOCK_EVENT_NAME = '2026 校园定向测试赛';
const MOCK_CONTROL_CODES = ['A7', '3K', 'T4', 'U9'];

interface MockRun {
  runId: number;
  playerName: string;
  bib: string;
  phase: RunPhase;
  uploadState: UploadState;
  finishType: FinishType | null;
  outcome: RunOutcome | null;
  appealState: AppealState;
  clockAnomaly: boolean;
  clockReviewState: ClockReviewState;
  serverStartedAt: number | null;
  lastContactAt: number | null;
  finishReceivedAt: number | null;
  uploadedCount: number;
  expectedCount: number;
  resultReadyAt: number | null;
  durationMs: number | null;
  approvedDurationMs: number | null;
  appealReason: string | null;
  resolveNote: string | null;
  clockReviewNote: string | null;
  clockReviewedBy: string | null;
  startedAtDevice: number | null;
  finishedAtDevice: number | null;
  startedBootId: string | null;
  finishedBootId: string | null;
  startedElapsedMs: number | null;
  finishedElapsedMs: number | null;
  /** Waiting-room cancellation: phase CLOSED, outcome null, registration_cancelled_at set. */
  registrationCancelled: boolean;
}

interface MockAttempt {
  attemptId: number;
  clientAttemptId: string;
  seq: number;
  attemptSeq: number;
  capturedAtDevice: number;
  capturedBootId: string;
  capturedElapsedMs: number;
  distanceM: number | null;
  gpsPass: boolean;
  ocrStatus: OcrStatus;
  ocrCode: string | null;
  ocrPass: boolean;
}

interface MockEventState {
  eventId: number;
  status: EventStatus;
  stateVersion: number;
  pendingReruns: number;
  reviewWindowSeconds: number;
  endedAt: number | null;
  baseTime: number;
  totalDistanceM: number;
  runs: MockRun[];
  attempts: Map<number, MockAttempt[]>;
  takeoverRequests: Map<string, { code: string; expiresAt: number }>;
}

let store: Map<number, MockEventState> | null = null;
const runEventIndex = new Map<number, number>();

export function resetMockAdminStore(): void {
  store = null;
  runEventIndex.clear();
}

function mockError(status: number, code: string, message: string): ApiClientError {
  return new ApiClientError(status, code, message);
}

function minutesAgo(base: number, minutes: number): number {
  return base - minutes * 60_000;
}

function createRunner(
  runId: number,
  playerName: string,
  bib: string,
  phase: RunPhase,
  uploadState: UploadState,
  overrides: Partial<MockRun> = {},
): MockRun {
  return {
    runId,
    playerName,
    bib,
    phase,
    uploadState,
    finishType: null,
    outcome: null,
    appealState: 'NONE',
    clockAnomaly: false,
    clockReviewState: 'NONE',
    serverStartedAt: null,
    lastContactAt: null,
    finishReceivedAt: null,
    uploadedCount: 0,
    expectedCount: MOCK_CONTROL_CODES.length,
    resultReadyAt: null,
    durationMs: null,
    approvedDurationMs: null,
    appealReason: null,
    resolveNote: null,
    clockReviewNote: null,
    clockReviewedBy: null,
    startedAtDevice: null,
    finishedAtDevice: null,
    startedBootId: null,
    finishedBootId: null,
    startedElapsedMs: null,
    finishedElapsedMs: null,
    registrationCancelled: false,
    ...overrides,
  };
}

function createState(eventId: number): MockEventState {
  const base = Date.now();
  const boot = 'boot-demo-7f2a';
  const runs: MockRun[] = [
    createRunner(1001, '陈晓', 'A01', 'RUNNING', 'NONE', {
      serverStartedAt: minutesAgo(base, 6),
      lastContactAt: minutesAgo(base, 1),
      startedAtDevice: minutesAgo(base, 6),
      startedBootId: boot,
      startedElapsedMs: 120_000,
    }),
    createRunner(1002, '李明', 'A02', 'FINISHING', 'UPLOADING', {
      finishType: 'FINISHED',
      serverStartedAt: minutesAgo(base, 12),
      lastContactAt: minutesAgo(base, 2),
      finishReceivedAt: minutesAgo(base, 3),
      startedAtDevice: minutesAgo(base, 12),
      finishedAtDevice: minutesAgo(base, 3),
      startedBootId: boot,
      finishedBootId: boot,
      startedElapsedMs: 300_000,
      finishedElapsedMs: 1_020_000,
      uploadedCount: 2,
    }),
    createRunner(1003, '王倩', 'A03', 'FINISHING', 'UPLOADING', {
      finishType: 'FINISHED',
      serverStartedAt: minutesAgo(base, 15),
      lastContactAt: minutesAgo(base, 1),
      finishReceivedAt: minutesAgo(base, 4),
      startedAtDevice: minutesAgo(base, 15),
      finishedAtDevice: minutesAgo(base, 4),
      startedBootId: boot,
      finishedBootId: boot,
      startedElapsedMs: 90_000,
      finishedElapsedMs: 610_000,
      uploadedCount: 3,
    }),
    createRunner(1004, '张伟', 'A04', 'SUBMITTED', 'READY', {
      finishType: 'FINISHED',
      outcome: 'VALID',
      serverStartedAt: minutesAgo(base, 20),
      lastContactAt: minutesAgo(base, 5),
      finishReceivedAt: minutesAgo(base, 7),
      resultReadyAt: base - 30_000,
      startedAtDevice: minutesAgo(base, 20),
      finishedAtDevice: minutesAgo(base, 7),
      startedBootId: boot,
      finishedBootId: boot,
      startedElapsedMs: 60_000,
      finishedElapsedMs: 780_000,
      durationMs: 720_000,
      uploadedCount: 4,
    }),
    createRunner(1005, '刘洋', 'A05', 'SUBMITTED', 'READY', {
      finishType: 'FINISHED',
      outcome: 'INVALID',
      appealState: 'APPEALED',
      appealReason: '第 3 点照片中点标符号清晰，但 OCR 未识别，申请人工复核。',
      serverStartedAt: minutesAgo(base, 26),
      lastContactAt: minutesAgo(base, 8),
      finishReceivedAt: minutesAgo(base, 10),
      resultReadyAt: minutesAgo(base, 8),
      startedAtDevice: minutesAgo(base, 26),
      finishedAtDevice: minutesAgo(base, 10),
      startedBootId: boot,
      finishedBootId: boot,
      startedElapsedMs: 30_000,
      finishedElapsedMs: 660_000,
      durationMs: 630_000,
      uploadedCount: 4,
    }),
    createRunner(1006, '赵敏', 'A06', 'SUBMITTED', 'READY', {
      finishType: 'FINISHED',
      outcome: 'VALID',
      clockAnomaly: true,
      clockReviewState: 'PENDING',
      serverStartedAt: minutesAgo(base, 31),
      lastContactAt: minutesAgo(base, 11),
      finishReceivedAt: minutesAgo(base, 13),
      resultReadyAt: minutesAgo(base, 11),
      startedAtDevice: minutesAgo(base, 31),
      finishedAtDevice: minutesAgo(base, 13),
      startedBootId: 'boot-demo-5c11',
      finishedBootId: 'boot-demo-9d02',
      startedElapsedMs: 2_400_000,
      finishedElapsedMs: 150_000,
      durationMs: 645_000,
      uploadedCount: 4,
    }),
    createRunner(1007, '孙浩', 'A07', 'SUBMITTED', 'READY', {
      finishType: 'FINISHED',
      outcome: 'VALID',
      clockAnomaly: true,
      clockReviewState: 'APPROVED',
      approvedDurationMs: 702_000,
      clockReviewedBy: '现场管理员',
      serverStartedAt: minutesAgo(base, 36),
      lastContactAt: minutesAgo(base, 15),
      finishReceivedAt: minutesAgo(base, 17),
      resultReadyAt: minutesAgo(base, 15),
      startedAtDevice: minutesAgo(base, 36),
      finishedAtDevice: minutesAgo(base, 17),
      startedBootId: 'boot-demo-5c11',
      finishedBootId: 'boot-demo-9d02',
      startedElapsedMs: 3_600_000,
      finishedElapsedMs: 700_000,
      durationMs: 690_000,
      uploadedCount: 4,
    }),
    createRunner(1008, '周雨', 'A08', 'REGISTERED', 'NONE', {
      lastContactAt: minutesAgo(base, 4),
    }),
    createRunner(1009, '吴凡', 'A09', 'SUBMITTED', 'READY', {
      finishType: 'FINISHED',
      outcome: 'VALID',
      clockAnomaly: true,
      clockReviewState: 'PENDING',
      serverStartedAt: minutesAgo(base, 41),
      lastContactAt: minutesAgo(base, 18),
      finishReceivedAt: minutesAgo(base, 20),
      resultReadyAt: minutesAgo(base, 18),
      startedAtDevice: minutesAgo(base, 41),
      finishedAtDevice: minutesAgo(base, 20),
      startedBootId: 'boot-demo-1a44',
      finishedBootId: 'boot-demo-6b73',
      startedElapsedMs: 1_200_000,
      finishedElapsedMs: 210_000,
      durationMs: 810_000,
      uploadedCount: 4,
    }),
    createRunner(1010, '郑一', 'A10', 'SUBMITTED', 'READY', {
      finishType: 'FINISHED',
      outcome: 'INVALID',
      appealState: 'APPEALED',
      appealReason: 'GPS 漂移超过容许半径，但照片顺序与符号均正确。',
      serverStartedAt: minutesAgo(base, 46),
      lastContactAt: minutesAgo(base, 22),
      finishReceivedAt: minutesAgo(base, 24),
      resultReadyAt: minutesAgo(base, 22),
      startedAtDevice: minutesAgo(base, 46),
      finishedAtDevice: minutesAgo(base, 24),
      startedBootId: boot,
      finishedBootId: boot,
      startedElapsedMs: 45_000,
      finishedElapsedMs: 930_000,
      durationMs: 885_000,
      uploadedCount: 4,
    }),
    createRunner(1011, '林可', 'A11', 'CLOSED', 'NONE', {
      lastContactAt: minutesAgo(base, 3),
      registrationCancelled: true,
      expectedCount: MOCK_CONTROL_CODES.length,
    }),
  ];

  return {
    eventId,
    status: 'PUBLISHED',
    stateVersion: 7,
    pendingReruns: 0,
    reviewWindowSeconds: 120,
    endedAt: null,
    baseTime: base,
    totalDistanceM: 2400,
    runs,
    attempts: new Map(),
    takeoverRequests: new Map(),
  };
}

function getState(eventId: number): MockEventState {
  if (!store) store = new Map();
  const existing = store.get(eventId);
  if (existing) return existing;
  const created = createState(eventId);
  store.set(eventId, created);
  for (const run of created.runs) {
    runEventIndex.set(run.runId, eventId);
  }
  return created;
}

function findRun(state: MockEventState, runId: number): MockRun {
  const run = state.runs.find((item) => item.runId === runId);
  if (!run) throw mockError(404, 'RUN_NOT_FOUND', '未找到对应的参赛记录。');
  return run;
}

function ensureAttempts(state: MockEventState, run: MockRun): MockAttempt[] {
  const existing = state.attempts.get(run.runId);
  if (existing) return existing;
  const captured = run.serverStartedAt ?? Date.now() - 300_000;
  const boot = run.startedBootId ?? 'boot-demo-7f2a';
  const attempt = (
    index: number,
    seq: number,
    attemptSeq: number,
    gpsPass: boolean,
    distanceM: number | null,
    ocrStatus: OcrStatus,
    ocrCode: string | null,
    ocrPass: boolean,
  ): MockAttempt => ({
    attemptId: run.runId * 10 + index,
    clientAttemptId: `demo-${run.runId}-${index}`,
    seq,
    attemptSeq,
    capturedAtDevice: captured + index * 60_000,
    capturedBootId: boot,
    capturedElapsedMs: 60_000 + index * 60_000,
    distanceM,
    gpsPass,
    ocrStatus,
    ocrCode,
    ocrPass,
  });
  const created: MockAttempt[] = [
    attempt(1, 1, 1, true, 8.2, 'SKIPPED_GPS_PASS', null, false),
    attempt(2, 2, 2, false, 41.6, 'DONE', MOCK_CONTROL_CODES[1], true),
    attempt(3, 3, 3, false, 96.4, 'FAILED', null, false),
    attempt(4, 4, 4, true, 11.7, 'SKIPPED_GPS_PASS', null, false),
    attempt(5, 3, 5, false, 58.9, 'DONE', 'T5', false),
  ];
  state.attempts.set(run.runId, created);
  return created;
}

function toAttemptSummary(attempt: MockAttempt): AttemptSummary {
  return {
    attempt_id: attempt.attemptId,
    client_attempt_id: attempt.clientAttemptId,
    seq: attempt.seq,
    attempt_seq: attempt.attemptSeq,
    captured_at_device: attempt.capturedAtDevice,
    captured_boot_id: attempt.capturedBootId,
    captured_elapsed_ms: attempt.capturedElapsedMs,
    distance_m: attempt.distanceM,
    gps_pass: attempt.gpsPass,
    ocr_status: attempt.ocrStatus,
    ocr_code: attempt.ocrCode,
    ocr_pass: attempt.ocrPass,
    photo_url: '',
  };
}

function toReviewAttempt(attempt: MockAttempt): ReviewAttemptDetail {
  return {
    ...toAttemptSummary(attempt),
    lng_wgs84: 116.397_428,
    lat_wgs84: 39.908_723,
    accuracy_m: 12.4,
    gps_fix_age_ms: 2_800,
    gps_provider: 'gps',
    lng_gcj02: 116.403_644,
    lat_gcj02: 39.910_068,
    ocr_raw: attempt.ocrCode ? { text: attempt.ocrCode, confidence: 0.82 } : null,
  };
}

function buildControls(attempts: MockAttempt[]): ControlResultItem[] {
  return MOCK_CONTROL_CODES.map((code, index) => {
    const seq = index + 1;
    const seqAttempts = attempts
      .filter((attempt) => attempt.seq === seq)
      .sort((left, right) => left.attemptSeq - right.attemptSeq);
    const adopted = seqAttempts.find((attempt) => attempt.gpsPass || attempt.ocrPass) ?? null;
    const latest = seqAttempts.length > 0 ? seqAttempts[seqAttempts.length - 1] : null;
    return {
      seq,
      expected_code: code,
      passed: adopted !== null,
      failure_reason: adopted ? null : 'NOT_PASSED',
      first_attempt: seqAttempts[0] ? toAttemptSummary(seqAttempts[0]) : null,
      adopted_attempt: adopted ? toAttemptSummary(adopted) : null,
      latest_attempt: latest ? toAttemptSummary(latest) : null,
      status_text: adopted
        ? adopted.gpsPass
          ? 'GPS 已通过，未执行 OCR。'
          : 'GPS 未通过，由 OCR 命中符号。'
        : 'GPS 与 OCR 均未通过，可在仲裁页补跑 OCR。',
    };
  });
}

function monitorCounts(state: MockEventState): EventMonitorResponse['counts'] {
  const occupying = state.runs.filter(
    (run) =>
      run.phase === 'REGISTERED' ||
      run.phase === 'RUNNING' ||
      run.phase === 'FINISHING' ||
      (run.uploadState === 'VERIFYING' && run.phase !== 'SUBMITTED' && run.phase !== 'CLOSED'),
  ).length;
  return {
    registered: state.runs.length,
    registration_cancelled: state.runs.filter((run) => run.registrationCancelled).length,
    occupied: occupying,
    started_reported: state.runs.filter((run) => run.serverStartedAt !== null).length,
    finishing_missing: state.runs.filter(
      (run) => run.finishReceivedAt !== null && run.uploadState !== 'READY' && run.uploadedCount < run.expectedCount,
    ).length,
    verifying: state.runs.filter((run) => run.uploadState === 'VERIFYING').length,
    ready: state.runs.filter((run) => run.uploadState === 'READY').length,
    pending_clock_reviews: state.runs.filter((run) => run.clockReviewState === 'PENDING').length,
    pending_appeals: state.runs.filter((run) => run.appealState === 'APPEALED').length,
  };
}

function monitorTelemetry(state: MockEventState): TelemetrySummary {
  const enrolled = state.runs.filter((run) => !run.registrationCancelled);
  const finished = enrolled.filter(
    (run) => run.finishType === 'FINISHED' && run.finishReceivedAt !== null,
  );
  const pendingAppeals = state.runs
    .filter((run) => run.appealState === 'APPEALED')
    .sort((left, right) => left.runId - right.runId)
    .map((run) => ({ run_id: run.runId, bib: run.bib, player_name: run.playerName }));
  const leader = enrolled
    .filter(
      (run) =>
        run.finishType === 'FINISHED' &&
        run.finishReceivedAt !== null &&
        run.outcome === 'VALID' &&
        (run.clockReviewState === 'NONE' || run.clockReviewState === 'APPROVED'),
    )
    .map((run) => ({ run, elapsed: run.approvedDurationMs ?? run.durationMs }))
    .filter((entry): entry is { run: MockRun; elapsed: number } =>
      entry.elapsed !== null && entry.elapsed > 0,
    )
    .sort((left, right) => left.elapsed - right.elapsed || left.run.runId - right.run.runId)[0];
  const since = state.baseTime - 600_000;
  return {
    active_runners: enrolled.filter(
      (run) => run.phase === 'RUNNING' && run.finishReceivedAt === null,
    ).length,
    total_runners: enrolled.length,
    finished_runners: finished.length,
    finish_rate: enrolled.length ? finished.length / enrolled.length : 0,
    fastest_pace_sec_per_km: leader ? leader.elapsed / state.totalDistanceM : null,
    leader_bib: leader ? leader.run.bib : null,
    recent_10m_finishes: finished.filter(
      (run) =>
        run.finishReceivedAt !== null &&
        run.finishReceivedAt >= since &&
        run.finishReceivedAt <= state.baseTime,
    ).length,
    pending_appeals_count: pendingAppeals.length,
    pending_appeals: pendingAppeals,
    pending_clock_reviews_count: enrolled.filter(
      (run) => run.clockReviewState === 'PENDING',
    ).length,
  };
}

function toMonitorRunner(run: MockRun): MonitorRunnerItem {
  return {
    run_id: run.runId,
    player_name: run.playerName,
    bib: run.bib,
    phase: run.phase,
    upload_state: run.uploadState,
    finish_type: run.finishType,
    outcome: run.outcome,
    appeal_state: run.appealState,
    clock_anomaly: run.clockAnomaly,
    clock_review_state: run.clockReviewState,
    server_started_at: run.serverStartedAt,
    last_contact_at: run.lastContactAt,
    finish_received_at: run.finishReceivedAt,
    uploaded_count: run.uploadedCount,
    expected_count: run.expectedCount,
    result_ready_at: run.resultReadyAt,
  };
}

function toClockReviewItem(run: MockRun): ClockReviewItem {
  return {
    run_id: run.runId,
    player_name: run.playerName,
    bib: run.bib,
    phase: run.phase,
    outcome: run.outcome,
    clock_anomaly: run.clockAnomaly,
    clock_review_state: run.clockReviewState,
    started_at_device: run.startedAtDevice,
    finished_at_device: run.finishedAtDevice,
    started_boot_id: run.startedBootId,
    finished_boot_id: run.finishedBootId,
    duration_ms: run.durationMs,
    server_started_at: run.serverStartedAt,
    finish_received_at: run.finishReceivedAt,
  };
}

function toAppealItem(run: MockRun): AppealSummaryItem {
  return {
    run_id: run.runId,
    player_name: run.playerName,
    bib: run.bib,
    phase: run.phase,
    outcome: run.outcome,
    appeal_state: run.appealState,
    appeal_reason: run.appealReason,
    clock_anomaly: run.clockAnomaly,
    clock_review_state: run.clockReviewState,
    result_ready_at: run.resultReadyAt,
  };
}

function toEndPreviewRunner(run: MockRun): EndPreviewRunner {
  return {
    run_id: run.runId,
    player_name: run.playerName,
    bib: run.bib,
    phase: run.phase,
    upload_state: run.uploadState,
    outcome: run.outcome,
    appeal_state: run.appealState,
    clock_review_state: run.clockReviewState,
    uploaded_count: run.uploadedCount,
    expected_count: run.expectedCount,
    result_ready_at: run.resultReadyAt,
  };
}

function endPreview(state: MockEventState): EndEventPreviewResponse {
  const now = Date.now();
  const notFinished = state.runs.filter(
    (run) => run.phase === 'REGISTERED' || run.phase === 'RUNNING',
  );
  const incomplete = state.runs.filter(
    (run) => run.finishReceivedAt !== null && run.uploadState !== 'READY' && run.uploadState !== 'VERIFYING',
  );
  const verifying = state.runs.filter((run) => run.uploadState === 'VERIFYING');
  const pendingClock = state.runs.filter((run) => run.clockReviewState === 'PENDING');
  const pendingAppeals = state.runs.filter((run) => run.appealState === 'APPEALED');
  const inReviewWindow = state.runs.filter(
    (run) =>
      run.uploadState === 'READY' &&
      run.outcome !== null &&
      run.appealState === 'NONE' &&
      run.clockReviewState !== 'PENDING' &&
      run.resultReadyAt !== null &&
      now - run.resultReadyAt < state.reviewWindowSeconds * 1000,
  );
  const blocked = verifying.length > 0 || state.pendingReruns > 0;
  const canNormal =
    !blocked &&
    notFinished.length === 0 &&
    incomplete.length === 0 &&
    pendingClock.length === 0 &&
    pendingAppeals.length === 0 &&
    inReviewWindow.length === 0;
  return {
    event_id: state.eventId,
    status: state.status,
    state_version: state.stateVersion,
    pending_reruns: state.pendingReruns,
    can_normal_end: canNormal,
    can_force_end: !blocked && state.status === 'PUBLISHED',
    review_window_seconds: state.reviewWindowSeconds,
    not_finished: notFinished.map(toEndPreviewRunner),
    incomplete_upload: incomplete.map(toEndPreviewRunner),
    verifying: verifying.map(toEndPreviewRunner),
    pending_clock_reviews: pendingClock.map(toEndPreviewRunner),
    pending_appeals: pendingAppeals.map(toEndPreviewRunner),
    in_review_window: inReviewWindow.map(toEndPreviewRunner),
  };
}

function leaderboard(state: MockEventState): LeaderboardResponse {
  const eligible = state.runs.filter(
    (run) =>
      run.outcome === 'VALID' &&
      (run.clockReviewState === 'NONE' || run.clockReviewState === 'APPROVED'),
  );
  const rows = eligible
    .map((run) => ({
      run,
      time: run.approvedDurationMs ?? run.durationMs,
    }))
    .filter((row): row is { run: MockRun; time: number } => row.time !== null)
    .sort((left, right) => left.time - right.time);
  const entries: LeaderboardEntry[] = [];
  let rank = 0;
  let previousTime: number | null = null;
  rows.forEach((row, index) => {
    if (previousTime === null || row.time !== previousTime) {
      rank = index + 1;
      previousTime = row.time;
    }
    const tied = rows.filter((candidate) => candidate.time === row.time).length > 1;
    entries.push({
      rank,
      run_id: row.run.runId,
      player_name: row.run.playerName,
      bib: row.run.bib,
      effective_duration_ms: row.time,
      duration_ms: row.run.durationMs,
      approved_duration_ms: row.run.approvedDurationMs,
      clock_review_state: row.run.clockReviewState,
      tied,
      started_at_device: row.run.startedAtDevice,
      server_started_at: row.run.serverStartedAt,
    });
  });
  return {
    event_id: state.eventId,
    event_name: MOCK_EVENT_NAME,
    status: state.status,
    locked: state.status === 'ENDED',
    ended_at: state.endedAt,
    entries,
  };
}

export interface MockAdminApi {
  lookupEvent(joinCode: string): EventByCodeResponse;
  createSession(eventId: number, pin: string): EventAdminSessionResponse;
  getMonitor(eventId: number): EventMonitorResponse;
  listClockReviews(eventId: number): ClockReviewsListResponse;
  submitClockReview(runId: number, body: ClockReviewDecisionRequest): ClockReviewDecisionResponse;
  listAppeals(eventId: number): AppealsListResponse;
  getRunReview(runId: number, eventId: number): RunReviewResponse;
  resolveAppeal(runId: number, eventId: number, body: ResolveAppealRequest): ResolveAppealResponse;
  rerunOcr(eventId: number, runId: number, attemptId: number): RunOcrRerunResponse;
  issueTakeoverCode(eventId: number, runId: number, requestId: string): IssueTakeoverCodeResponse;
  getEndPreview(eventId: number): EndEventPreviewResponse;
  endEvent(eventId: number, body: EndEventRequest): EndEventResponse;
  getLeaderboard(eventId: number): LeaderboardResponse;
}

export function getMockAdminApi(): MockAdminApi {
  return {
    lookupEvent(joinCode) {
      if (!/^[A-Z0-9]{6}$/.test(joinCode)) {
        throw mockError(404, 'EVENT_NOT_FOUND', '未找到对应赛事。');
      }
      return {
        rule_version: 'RETAKE_V2',
        event_id: 1,
        name: MOCK_EVENT_NAME,
        status: 'PUBLISHED',
        control_count: MOCK_CONTROL_CODES.length,
      };
    },

    createSession(eventId, pin) {
      if (!/^\d{6}$/.test(pin)) {
        throw mockError(401, 'INVALID_PIN', '管理员 PIN 不正确。演示模式需输入 6 位数字 PIN。');
      }
      return {
        admin_token: `mock-event-admin-${eventId}`,
        event_id: eventId,
        expires_at: Date.now() + 12 * 60 * 60 * 1000,
      };
    },

    getMonitor(eventId) {
      const state = getState(eventId);
      return {
        event_id: state.eventId,
        status: state.status,
        state_version: state.stateVersion,
        counts: monitorCounts(state),
        runners: state.runs.map(toMonitorRunner),
        telemetry: monitorTelemetry(state),
      };
    },

    listClockReviews(eventId) {
      const state = getState(eventId);
      return {
        event_id: state.eventId,
        items: state.runs
          .filter((run) => run.clockReviewState === 'PENDING')
          .map(toClockReviewItem),
      };
    },

    submitClockReview(runId, body) {
      const indexedEventId = runEventIndex.get(runId);
      let state = indexedEventId === undefined ? undefined : store?.get(indexedEventId);
      if (!state) {
        // 演示层按单赛事运行；管理员若刷新直达核时页，懒创建默认赛事状态。
        const fallback = getState(1);
        if (fallback.runs.some((run) => run.runId === runId)) state = fallback;
      }
      if (!state) throw mockError(404, 'RUN_NOT_FOUND', '未找到对应的参赛记录。');
      const run = findRun(state, runId);
      if (run.clockReviewState !== 'PENDING' || run.outcome !== 'VALID') {
        throw mockError(409, 'CLOCK_REVIEW_CONFLICT', '该记录不在待核时状态。');
      }
      if (body.decision === 'APPROVED') {
        if (!body.approved_duration_ms || body.approved_duration_ms <= 0) {
          throw mockError(422, 'APPROVED_DURATION_REQUIRED', '批准核时必须提供正整数核准用时。');
        }
        run.clockReviewState = 'APPROVED';
        run.approvedDurationMs = Math.round(body.approved_duration_ms);
        run.clockReviewNote = body.clock_review_note ?? null;
      } else {
        const note = body.clock_review_note?.trim();
        if (!note) {
          throw mockError(422, 'CLOCK_REVIEW_NOTE_REQUIRED', '核时驳回必须填写原因。');
        }
        run.clockReviewState = 'REJECTED';
        run.outcome = 'INVALID';
        run.phase = 'CLOSED';
        run.appealState = 'REJECTED';
        run.clockReviewNote = note;
      }
      run.clockReviewedBy = body.reviewed_by?.trim() || '现场管理员';
      state.stateVersion += 1;
      return {
        run_id: run.runId,
        phase: run.phase,
        outcome: run.outcome,
        appeal_state: run.appealState,
        clock_review_state: run.clockReviewState,
        approved_duration_ms: run.approvedDurationMs,
        clock_review_note: run.clockReviewNote,
        clock_reviewed_by: run.clockReviewedBy,
      };
    },

    listAppeals(eventId) {
      const state = getState(eventId);
      return {
        event_id: state.eventId,
        items: state.runs.filter((run) => run.appealState === 'APPEALED').map(toAppealItem),
      };
    },

    getRunReview(runId, eventId) {
      const state = getState(eventId);
      const run = findRun(state, runId);
      const attempts = ensureAttempts(state, run);
      return {
        rule_version: 'RETAKE_V2',
        run_id: run.runId,
        event_id: state.eventId,
        player_name: run.playerName,
        bib: run.bib,
        phase: run.phase,
        upload_state: run.uploadState,
        finish_type: run.finishType,
        outcome: run.outcome,
        appeal_state: run.appealState,
        appeal_reason: run.appealReason,
        resolve_note: run.resolveNote,
        started_at_device: run.startedAtDevice,
        finished_at_device: run.finishedAtDevice,
        started_boot_id: run.startedBootId,
        finished_boot_id: run.finishedBootId,
        started_elapsed_ms: run.startedElapsedMs,
        finished_elapsed_ms: run.finishedElapsedMs,
        duration_ms: run.durationMs,
        server_started_at: run.serverStartedAt,
        finish_received_at: run.finishReceivedAt,
        clock_anomaly: run.clockAnomaly,
        clock_review_state: run.clockReviewState,
        approved_duration_ms: run.approvedDurationMs,
        clock_review_note: run.clockReviewNote,
        clock_reviewed_by: run.clockReviewedBy,
        controls: buildControls(attempts),
        attempts: attempts.map(toReviewAttempt),
      };
    },

    resolveAppeal(runId, eventId, body) {
      const state = getState(eventId);
      const run = findRun(state, runId);
      if (run.appealState !== 'APPEALED') {
        throw mockError(409, 'APPEAL_STATE_CONFLICT', '该记录当前不在待仲裁状态。');
      }
      const note = body.note?.trim();
      if (!note) {
        throw mockError(422, 'RESOLVE_NOTE_REQUIRED', '仲裁必须填写说明。');
      }
      if (body.decision === 'ACCEPT') {
        run.appealState = 'ACCEPTED';
        run.outcome = 'VALID';
        run.clockReviewState = run.clockAnomaly ? 'PENDING' : run.clockReviewState;
      } else {
        run.appealState = 'REJECTED';
        run.outcome = 'INVALID';
      }
      run.resolveNote = note;
      run.phase = 'SUBMITTED';
      state.stateVersion += 1;
      return {
        run_id: run.runId,
        phase: run.phase,
        outcome: run.outcome,
        appeal_state: run.appealState,
        clock_review_state: run.clockReviewState,
        resolve_note: run.resolveNote,
      };
    },

    rerunOcr(eventId, runId, attemptId) {
      const state = getState(eventId);
      const run = findRun(state, runId);
      if (run.uploadState !== 'READY') {
        throw mockError(409, 'RUN_NOT_READY', '仅已出分记录可补跑 OCR。');
      }
      const attempts = ensureAttempts(state, run);
      const attempt = attempts.find((item) => item.attemptId === attemptId);
      if (!attempt) throw mockError(404, 'ATTEMPT_NOT_FOUND', '未找到对应打卡尝试。');
      if (attempt.ocrStatus !== 'PENDING') {
        attempt.ocrStatus = 'PENDING';
        state.pendingReruns += 1;
        state.stateVersion += 1;
      }
      return {
        run_id: run.runId,
        attempt_id: attempt.attemptId,
        ocr_status: 'PENDING',
        queued: true,
      };
    },

    issueTakeoverCode(eventId, runId, requestId) {
      const state = getState(eventId);
      const run = findRun(state, runId);
      if (!['REGISTERED', 'RUNNING', 'FINISHING'].includes(run.phase)) {
        throw mockError(409, 'RUN_NOT_ACTIVE', '仅进行中的参赛记录可签发接管码。');
      }
      const cached = state.takeoverRequests.get(requestId);
      const code = cached?.code ?? String((runId * 137) % 1_000_000).padStart(6, '0');
      const expiresAt = cached?.expiresAt ?? Date.now() + 10 * 60 * 1000;
      state.takeoverRequests.set(requestId, { code, expiresAt });
      return {
        event_id: state.eventId,
        run_id: run.runId,
        code,
        qr_payload: `orienteering://takeover?event=${state.eventId}&run=${run.runId}&code=${code}`,
        expires_at: expiresAt,
      };
    },

    getEndPreview(eventId) {
      return endPreview(getState(eventId));
    },

    endEvent(eventId, body) {
      const state = getState(eventId);
      const preview = endPreview(state);
      if (preview.verifying?.length || state.pendingReruns > 0) {
        throw mockError(
          409,
          'VERIFICATION_IN_PROGRESS',
          '存在核验中或待完成的补跑 OCR，请等待后台完成后刷新关赛预览。',
        );
      }
      if (state.status !== 'PUBLISHED') {
        throw mockError(410, 'EVENT_ENDED', '赛事已结束。');
      }
      if (body.expected_state_version !== state.stateVersion) {
        throw mockError(409, 'STATE_VERSION_CONFLICT', '关赛预览已过期，请刷新后重试。');
      }
      const ids = (items: EndPreviewRunner[] | undefined) => (items ?? []).map((item) => item.run_id);
      const sameSet = (left: number[], right: number[]) =>
        left.length === right.length &&
        [...left].sort((a, b) => a - b).join(',') === [...right].sort((a, b) => a - b).join(',');
      if (body.mode === 'NORMAL') {
        if (!preview.can_normal_end) {
          throw mockError(409, 'END_CONDITIONS_UNMET', '仍有未清零的关赛条件，正常关赛被拒绝。');
        }
      } else {
        if (!sameSet(body.confirm_dnf_run_ids ?? [], ids(preview.not_finished))) {
          throw mockError(409, 'DNF_CONFIRMATION_REQUIRED', '请确认全部未完成记录的 DNF 处置。');
        }
        if (
          !sameSet(
            body.confirm_incomplete_upload_run_ids ?? [],
            ids(preview.incomplete_upload),
          )
        ) {
          throw mockError(409, 'INCOMPLETE_CONFIRMATION_REQUIRED', '请确认全部缺件记录的处置。');
        }
        if (
          !sameSet(body.confirm_keep_appealed_run_ids ?? [], ids(preview.pending_appeals))
        ) {
          throw mockError(409, 'APPEAL_CONFIRMATION_REQUIRED', '请确认待处理申诉的处置。');
        }
        if (
          !sameSet(
            body.confirm_in_review_window_run_ids ?? [],
            ids(preview.in_review_window),
          )
        ) {
          throw mockError(409, 'REVIEW_WINDOW_CONFIRMATION_REQUIRED', '请确认查看申诉窗口内记录的处置。');
        }
        if ((preview.pending_clock_reviews?.length ?? 0) > 0 && !body.reject_pending_clock_reviews) {
          throw mockError(
            409,
            'PENDING_CLOCK_REVIEWS_UNCONFIRMED',
            '强制关赛前必须显式确认统一驳回待核时名单。',
          );
        }
      }

      let dnfCount = 0;
      let incompleteCount = 0;
      let rejectedClockCount = 0;
      let autoLockedCount = 0;
      for (const run of state.runs) {
        if (run.registrationCancelled) {
          // Waiting-room cancellations are an explicit legal terminal state.
          continue;
        }
        if (body.mode === 'FORCE') {
          if (run.phase === 'REGISTERED' || run.phase === 'RUNNING') {
            run.phase = 'CLOSED';
            run.outcome = 'DNF';
            dnfCount += 1;
            continue;
          }
          if (
            run.finishReceivedAt !== null &&
            run.uploadState !== 'READY' &&
            run.uploadState !== 'VERIFYING'
          ) {
            run.phase = 'CLOSED';
            run.outcome = 'INCOMPLETE_UPLOAD';
            incompleteCount += 1;
            continue;
          }
          if (run.clockReviewState === 'PENDING' && body.reject_pending_clock_reviews) {
            run.clockReviewState = 'REJECTED';
            run.outcome = 'INVALID';
            run.phase = 'CLOSED';
            run.appealState = 'REJECTED';
            run.clockReviewNote = body.reject_clock_review_note?.trim() || '强制关赛统一驳回';
            rejectedClockCount += 1;
            continue;
          }
        }
        if (run.appealState === 'NONE') {
          run.appealState = 'AUTO_LOCKED';
          autoLockedCount += 1;
        }
      }
      state.status = 'ENDED';
      state.endedAt = Date.now();
      state.stateVersion += 1;
      return {
        event_id: state.eventId,
        status: state.status,
        ended_at: state.endedAt,
        state_version: state.stateVersion,
        dnf_count: dnfCount,
        incomplete_upload_count: incompleteCount,
        rejected_clock_review_count: rejectedClockCount,
        auto_locked_count: autoLockedCount,
      };
    },

    getLeaderboard(eventId) {
      return leaderboard(getState(eventId));
    },
  };
}
