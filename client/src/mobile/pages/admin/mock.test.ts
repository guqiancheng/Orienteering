import { beforeEach, describe, expect, it } from 'vitest';
import { ApiClientError } from '../../../shared/api/client';
import { getMockAdminApi, resetMockAdminStore } from './mock';

const api = getMockAdminApi();

function expectApiError(run: () => unknown, status: number, code?: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ApiClientError);
    const clientError = error as ApiClientError;
    expect(clientError.status).toBe(status);
    if (code) expect(clientError.code).toBe(code);
    return;
  }
  throw new Error(`期望抛出 ${status} ${code ?? ''}，但请求成功`);
}

describe('App 管理员演示数据层', () => {
  beforeEach(() => {
    resetMockAdminStore();
  });

  it('看板按可证实状态统计，区分累计报名、候赛取消与当前占位', () => {
    const monitor = api.getMonitor(1);
    expect(monitor.counts.registered).toBe(11);
    expect(monitor.counts.registration_cancelled).toBe(1);
    expect(monitor.counts.occupied).toBe(4);
    expect(monitor.counts.started_reported).toBe(9);
    expect(monitor.counts.finishing_missing).toBe(2);
    expect(monitor.counts.ready).toBe(6);
    expect(monitor.counts.pending_clock_reviews).toBe(2);
    expect(monitor.counts.pending_appeals).toBe(2);
    expect(monitor.runners?.length).toBe(11);
  });

  it('看板内嵌实时态势摘要，与遥测聚合口径一致且不新增请求字段', () => {
    const monitor = api.getMonitor(1);
    expect(monitor.telemetry).toEqual({
      active_runners: 1,
      total_runners: 10,
      finished_runners: 8,
      finish_rate: 0.8,
      fastest_pace_sec_per_km: 292.5,
      leader_bib: 'A07',
      recent_10m_finishes: 4,
      pending_appeals_count: 2,
      pending_appeals: [
        { run_id: 1005, bib: 'A05', player_name: '刘洋' },
        { run_id: 1010, bib: 'A10', player_name: '郑一' },
      ],
      pending_clock_reviews_count: 2,
    });
  });

  it('关赛预览分类受影响的名单，正常关赛条件未满足', () => {
    const preview = api.getEndPreview(1);
    expect(preview.can_normal_end).toBe(false);
    expect(preview.can_force_end).toBe(true);
    expect(preview.pending_reruns).toBe(0);
    expect(preview.not_finished?.map((item) => item.run_id)).toEqual([1001, 1008]);
    expect(preview.incomplete_upload?.map((item) => item.run_id)).toEqual([1002, 1003]);
    expect(preview.verifying ?? []).toHaveLength(0);
    expect(preview.pending_clock_reviews?.map((item) => item.run_id)).toEqual([1006, 1009]);
    expect(preview.pending_appeals?.map((item) => item.run_id)).toEqual([1005, 1010]);
    expect(preview.in_review_window?.map((item) => item.run_id)).toEqual([1004]);
  });

  it('正常关赛在条件未清零时拒绝，强制关赛须先显式确认驳回待核时名单', () => {
    const preview = api.getEndPreview(1);
    const base = {
      expected_state_version: preview.state_version,
      confirm_dnf_run_ids: preview.not_finished?.map((item) => item.run_id),
      confirm_incomplete_upload_run_ids: preview.incomplete_upload?.map((item) => item.run_id),
      confirm_keep_appealed_run_ids: preview.pending_appeals?.map((item) => item.run_id),
      confirm_in_review_window_run_ids: preview.in_review_window?.map((item) => item.run_id),
    };
    expectApiError(
      () => api.endEvent(1, { ...base, mode: 'NORMAL', reject_pending_clock_reviews: false }),
      409,
      'END_CONDITIONS_UNMET',
    );
    expectApiError(
      () => api.endEvent(1, { ...base, mode: 'FORCE', reject_pending_clock_reviews: false }),
      409,
      'PENDING_CLOCK_REVIEWS_UNCONFIRMED',
    );
    const result = api.endEvent(1, {
      ...base,
      mode: 'FORCE',
      reject_pending_clock_reviews: true,
      reject_clock_review_note: '赛事结束前无法完成核时。',
    });
    expect(result.status).toBe('ENDED');
    expect(result.dnf_count).toBe(2);
    expect(result.incomplete_upload_count).toBe(2);
    expect(result.rejected_clock_review_count).toBe(2);
    expect(api.getEndPreview(1).status).toBe('ENDED');
    expect(api.getLeaderboard(1).locked).toBe(true);
  });

  it('补跑 OCR 进入 PENDING 后新增待补跑数并阻塞关赛', () => {
    const review = api.getRunReview(1005, 1);
    const failed = review.attempts?.find((attempt) => attempt.ocr_status === 'FAILED');
    expect(failed).toBeDefined();
    const rerun = api.rerunOcr(1, 1005, failed!.attempt_id);
    expect(rerun.ocr_status).toBe('PENDING');
    expect(api.getEndPreview(1).pending_reruns).toBe(1);
    expectApiError(
      () =>
        api.endEvent(1, {
          expected_state_version: api.getEndPreview(1).state_version,
          mode: 'FORCE',
          reject_pending_clock_reviews: true,
        }),
      409,
      'VERIFICATION_IN_PROGRESS',
    );
  });

  it('核时批准保留待核时列表收敛，并按核准用时参与并列排名', () => {
    const decision = api.submitClockReview(1006, {
      decision: 'APPROVED',
      approved_duration_ms: 720_000,
      clock_review_note: '与现场计时核对一致。',
      reviewed_by: '测试管理员',
    });
    expect(decision.clock_review_state).toBe('APPROVED');
    expect(decision.outcome).toBe('VALID');
    expect(api.listClockReviews(1).items?.map((item) => item.run_id)).toEqual([1009]);
    expect(api.getEndPreview(1).pending_clock_reviews?.map((item) => item.run_id)).toEqual([
      1009,
    ]);

    const board = api.getLeaderboard(1);
    const entries = board.entries ?? [];
    expect(entries.map((entry) => entry.run_id)).toEqual([1007, 1004, 1006]);
    expect(entries[1].rank).toBe(2);
    expect(entries[1].tied).toBe(true);
    expect(entries[2].rank).toBe(2);
    expect(entries[2].tied).toBe(true);
    expect(entries.every((entry) => typeof entry.started_at_device === 'number')).toBe(true);
  });

  it('核时驳回必须填写原因并关闭记录、移出榜单', () => {
    expectApiError(
      () => api.submitClockReview(1006, { decision: 'REJECTED', clock_review_note: '' }),
      422,
      'CLOCK_REVIEW_NOTE_REQUIRED',
    );
    const decision = api.submitClockReview(1006, {
      decision: 'REJECTED',
      clock_review_note: '设备重启导致计时中断。',
      reviewed_by: '测试管理员',
    });
    expect(decision.clock_review_state).toBe('REJECTED');
    expect(decision.outcome).toBe('INVALID');
    expect(decision.phase).toBe('CLOSED');
    expect(decision.appeal_state).toBe('REJECTED');
    expect(api.getLeaderboard(1).entries?.some((entry) => entry.run_id === 1006)).toBe(false);
  });

  it('申诉仲裁要求说明并按裁决结果更新状态', () => {
    expectApiError(
      () => api.resolveAppeal(1005, 1, { decision: 'REJECT', note: '' }),
      422,
      'RESOLVE_NOTE_REQUIRED',
    );
    const resolved = api.resolveAppeal(1005, 1, {
      decision: 'REJECT',
      note: '照片符号与点位不符。',
    });
    expect(resolved.appeal_state).toBe('REJECTED');
    expect(resolved.outcome).toBe('INVALID');
    expect(api.listAppeals(1).items?.map((item) => item.run_id)).toEqual([1010]);
  });

  it('接管码按请求幂等签发，且只允许进行中的记录', () => {
    const first = api.issueTakeoverCode(1, 1001, 'request-a');
    const second = api.issueTakeoverCode(1, 1001, 'request-a');
    expect(second.code).toBe(first.code);
    expect(second.qr_payload).toBe(first.qr_payload);
    expect(first.code).toMatch(/^\d{6}$/);
    expect(first.qr_payload).toContain(`code=${first.code}`);
    expectApiError(() => api.issueTakeoverCode(1, 1004, 'request-b'), 409, 'RUN_NOT_ACTIVE');
  });

  it('演示模式 PIN 仅接受 6 位数字，会话返回赛事 ID', () => {
    const session = api.createSession(7, '246810');
    expect(session.event_id).toBe(7);
    expect(session.admin_token.length).toBeGreaterThan(0);
    expectApiError(() => api.createSession(7, '12ab'), 401, 'INVALID_PIN');
  });
});
