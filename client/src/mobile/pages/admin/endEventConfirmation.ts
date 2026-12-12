import type { components } from '../../../shared/api/schema';

type EndPreview = components['schemas']['EndEventPreviewResponse'];
type EndPreviewRunner = components['schemas']['EndPreviewRunner'];
type EndMode = components['schemas']['EndEventMode'];
type EndEventRequest = components['schemas']['EndEventRequest'];

/** 强制关赛对话框里的逐项确认状态。 */
export interface ForceConfirmations {
  dnf: boolean;
  incomplete: boolean;
  appeals: boolean;
  reviewWindow: boolean;
  rejectClock: boolean;
  rejectNote: string;
}

export const EMPTY_CONFIRMATIONS: ForceConfirmations = {
  dnf: false,
  incomplete: false,
  appeals: false,
  reviewWindow: false,
  rejectClock: false,
  rejectNote: '',
};

/** 提取并排序名单 run_id，避免因接口返回顺序变化误判快照变更。 */
export function idsOf(items: EndPreviewRunner[] | undefined): number[] {
  return [...(items ?? [])]
    .map((item) => item.run_id)
    .sort((a, b) => a - b);
}

export interface ConfirmationNeeds {
  dnf: boolean;
  incomplete: boolean;
  appeals: boolean;
  reviewWindow: boolean;
  rejectClock: boolean;
}

export function needsForPreview(preview: EndPreview): ConfirmationNeeds {
  return {
    dnf: (preview.not_finished?.length ?? 0) > 0,
    incomplete: (preview.incomplete_upload?.length ?? 0) > 0,
    appeals: (preview.pending_appeals?.length ?? 0) > 0,
    reviewWindow: (preview.in_review_window?.length ?? 0) > 0,
    rejectClock: (preview.pending_clock_reviews?.length ?? 0) > 0,
  };
}

export function needsFromSnapshot(snapshot: PreviewSnapshot): ConfirmationNeeds {
  return {
    dnf: snapshot.dnf.length > 0,
    incomplete: snapshot.incomplete.length > 0,
    appeals: snapshot.appeals.length > 0,
    reviewWindow: snapshot.reviewWindow.length > 0,
    rejectClock: snapshot.rejectClock.length > 0,
  };
}

/** 校验强制关赛确认是否齐全，返回错误文案或 null（通过）。 */
export function validateForceConfirmations(
  preview: EndPreview | PreviewSnapshot,
  confirmations: ForceConfirmations,
): string | null {
  const needs = 'state_version' in preview && 'dnf' in preview
    ? needsFromSnapshot(preview)
    : needsForPreview(preview);
  if (
    (needs.dnf && !confirmations.dnf) ||
    (needs.incomplete && !confirmations.incomplete) ||
    (needs.appeals && !confirmations.appeals) ||
    (needs.reviewWindow && !confirmations.reviewWindow) ||
    (needs.rejectClock && !confirmations.rejectClock)
  ) {
    return '请逐项确认受影响名单的处置后再提交强制关赛。';
  }
  if (needs.rejectClock && !confirmations.rejectNote.trim()) {
    return '统一驳回待核时名单必须填写驳回说明。';
  }
  return null;
}

/** 确认对话框所绑定的预览快照：提交体与校验都基于此快照，而不是当前 live preview。 */
export interface PreviewSnapshot {
  state_version: number;
  dnf: number[];
  incomplete: number[];
  appeals: number[];
  reviewWindow: number[];
  rejectClock: number[];
}

export function snapshotOf(preview: EndPreview): PreviewSnapshot {
  return {
    state_version: preview.state_version,
    dnf: idsOf(preview.not_finished),
    incomplete: idsOf(preview.incomplete_upload),
    appeals: idsOf(preview.pending_appeals),
    reviewWindow: idsOf(preview.in_review_window),
    rejectClock: idsOf(preview.pending_clock_reviews),
  };
}

function sameIds(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** 判断两份快照是否一致：状态版本与各组名单都相同才算未变更。 */
export function sameSnapshot(a: PreviewSnapshot | null, b: PreviewSnapshot | null): boolean {
  if (!a || !b) return false;
  return (
    a.state_version === b.state_version &&
    sameIds(a.dnf, b.dnf) &&
    sameIds(a.incomplete, b.incomplete) &&
    sameIds(a.appeals, b.appeals) &&
    sameIds(a.reviewWindow, b.reviewWindow) &&
    sameIds(a.rejectClock, b.rejectClock)
  );
}

/** 提交闸门：防止重复提交、空快照或无模式时误发请求。 */
export function canSubmit(params: {
  submitting: boolean;
  snapshot: PreviewSnapshot | null;
  mode: EndMode | null;
}): boolean {
  return !params.submitting && params.snapshot !== null && params.mode !== null;
}

/** 用绑定快照构造请求体，确保勾选与名单来自同一份预览。 */
export function buildEndEventRequest(params: {
  snapshot: PreviewSnapshot;
  mode: EndMode;
  confirmations: ForceConfirmations;
}): EndEventRequest {
  const { snapshot, mode, confirmations } = params;
  return {
    expected_state_version: snapshot.state_version,
    mode,
    confirm_dnf_run_ids: mode === 'FORCE' ? snapshot.dnf : undefined,
    confirm_incomplete_upload_run_ids: mode === 'FORCE' ? snapshot.incomplete : undefined,
    confirm_keep_appealed_run_ids: mode === 'FORCE' ? snapshot.appeals : undefined,
    confirm_in_review_window_run_ids: mode === 'FORCE' ? snapshot.reviewWindow : undefined,
    reject_pending_clock_reviews: mode === 'FORCE' ? confirmations.rejectClock : false,
    reject_clock_review_note:
      mode === 'FORCE' && confirmations.rejectClock ? confirmations.rejectNote.trim() : null,
  };
}
