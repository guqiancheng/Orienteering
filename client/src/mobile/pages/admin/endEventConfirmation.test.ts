import { describe, expect, it } from 'vitest';
import type { components } from '../../../shared/api/schema';
import {
  EMPTY_CONFIRMATIONS,
  buildEndEventRequest,
  canSubmit,
  idsOf,
  needsForPreview,
  needsFromSnapshot,
  sameSnapshot,
  snapshotOf,
  validateForceConfirmations,
  type ForceConfirmations,
} from './endEventConfirmation';

type EndPreview = components['schemas']['EndEventPreviewResponse'];
type EndPreviewRunner = components['schemas']['EndPreviewRunner'];

function runner(runId: number): EndPreviewRunner {
  return {
    run_id: runId,
    player_name: `选手${runId}`,
    bib: `${runId}`,
    phase: 'FINISHED',
    upload_state: 'COMPLETE',
    uploaded_count: 1,
    expected_count: 1,
    outcome: null,
    clock_review_state: 'NONE',
    appeal_state: 'NONE',
  } as unknown as EndPreviewRunner;
}

function makePreview(patch: Partial<EndPreview> = {}): EndPreview {
  return {
    event_id: 1,
    state_version: 1,
    not_finished: [],
    incomplete_upload: [],
    verifying: [],
    pending_clock_reviews: [],
    pending_appeals: [],
    in_review_window: [],
    pending_reruns: 0,
    review_window_seconds: 0,
    can_normal_end: true,
    can_force_end: true,
    status: 'RUNNING',
    ...patch,
  } as EndPreview;
}

function fullConfirmations(): ForceConfirmations {
  return {
    dnf: true,
    incomplete: true,
    appeals: true,
    reviewWindow: true,
    rejectClock: true,
    rejectNote: '  赛事结束前无法完成核时  ',
  };
}

describe('endEventConfirmation', () => {
  it('idsOf 提取并排序 run_id，忽略 undefined', () => {
    expect(idsOf(undefined)).toEqual([]);
    expect(idsOf([runner(3), runner(1), runner(2)])).toEqual([1, 2, 3]);
  });

  it('snapshotOf 捕获状态版本与各组名单，并在比较时忽略名单顺序', () => {
    const a = makePreview({
      state_version: 5,
      not_finished: [runner(2), runner(1)],
      pending_clock_reviews: [runner(7)],
    });
    const b = makePreview({
      state_version: 5,
      not_finished: [runner(1), runner(2)],
      pending_clock_reviews: [runner(7)],
    });
    expect(sameSnapshot(snapshotOf(a), snapshotOf(b))).toBe(true);
  });

  it('状态版本变化即视为快照变更', () => {
    const a = makePreview({ state_version: 1 });
    const b = makePreview({ state_version: 2 });
    expect(sameSnapshot(snapshotOf(a), snapshotOf(b))).toBe(false);
  });

  it('任一组名单增删即视为快照变更（复现 S1：A 被替换为 B）', () => {
    const a = makePreview({ pending_clock_reviews: [runner(1)] });
    const b = makePreview({ pending_clock_reviews: [runner(1), runner(2)] });
    expect(sameSnapshot(snapshotOf(a), snapshotOf(b))).toBe(false);

    const c = makePreview({ not_finished: [runner(9)] });
    const d = makePreview({ not_finished: [runner(8)] });
    expect(sameSnapshot(snapshotOf(c), snapshotOf(d))).toBe(false);
  });

  it('needsForPreview / needsFromSnapshot 按各组是否存在标注', () => {
    const preview = makePreview({
      not_finished: [runner(1)],
      pending_clock_reviews: [runner(2)],
    });
    const needs = needsForPreview(preview);
    expect(needs).toEqual({
      dnf: true,
      incomplete: false,
      appeals: false,
      reviewWindow: false,
      rejectClock: true,
    });
    expect(needsFromSnapshot(snapshotOf(preview))).toEqual(needs);
  });

  it('validateForceConfirmations 缺任一项确认或驳回说明为空时返回错误', () => {
    const preview = makePreview({
      not_finished: [runner(1)],
      incomplete_upload: [runner(2)],
      pending_appeals: [runner(3)],
      in_review_window: [runner(4)],
      pending_clock_reviews: [runner(5)],
    });

    expect(validateForceConfirmations(preview, EMPTY_CONFIRMATIONS)).not.toBeNull();
    const missingNote = { ...fullConfirmations(), rejectNote: '   ' };
    expect(validateForceConfirmations(preview, missingNote)).not.toBeNull();
    expect(validateForceConfirmations(preview, fullConfirmations())).toBeNull();
  });

  it('buildEndEventRequest 强制关赛请求体完全绑定到快照，而非当前 live 预览', () => {
    const snapshot = snapshotOf(
      makePreview({
        state_version: 7,
        not_finished: [runner(10)],
        incomplete_upload: [runner(11)],
        pending_appeals: [runner(12)],
        in_review_window: [runner(13)],
        pending_clock_reviews: [runner(14)],
      }),
    );
    const request = buildEndEventRequest({
      snapshot,
      mode: 'FORCE',
      confirmations: fullConfirmations(),
    });
    expect(request.expected_state_version).toBe(7);
    expect(request.confirm_dnf_run_ids).toEqual([10]);
    expect(request.confirm_incomplete_upload_run_ids).toEqual([11]);
    expect(request.confirm_keep_appealed_run_ids).toEqual([12]);
    expect(request.confirm_in_review_window_run_ids).toEqual([13]);
    expect(request.reject_pending_clock_reviews).toBe(true);
    expect(request.reject_clock_review_note).toBe('赛事结束前无法完成核时');
  });

  it('buildEndEventRequest 正常关赛不带强制处置字段，版本仍取自快照', () => {
    const snapshot = snapshotOf(makePreview({ state_version: 9 }));
    const request = buildEndEventRequest({
      snapshot,
      mode: 'NORMAL',
      confirmations: EMPTY_CONFIRMATIONS,
    });
    expect(request.expected_state_version).toBe(9);
    expect(request.confirm_dnf_run_ids).toBeUndefined();
    expect(request.confirm_incomplete_upload_run_ids).toBeUndefined();
    expect(request.confirm_keep_appealed_run_ids).toBeUndefined();
    expect(request.confirm_in_review_window_run_ids).toBeUndefined();
    expect(request.reject_pending_clock_reviews).toBe(false);
    expect(request.reject_clock_review_note).toBeNull();
  });

  it('canSubmit 防止重复提交与空快照提交', () => {
    const snapshot = snapshotOf(makePreview({ state_version: 1 }));
    expect(canSubmit({ submitting: true, snapshot, mode: 'FORCE' })).toBe(false);
    expect(canSubmit({ submitting: false, snapshot: null, mode: 'FORCE' })).toBe(false);
    expect(canSubmit({ submitting: false, snapshot, mode: null })).toBe(false);
    expect(canSubmit({ submitting: false, snapshot, mode: 'FORCE' })).toBe(true);
  });
});
