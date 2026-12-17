import type { components } from '../../../shared/api/schema';

type RunPhase = components['schemas']['RunPhase'];
type UploadState = components['schemas']['UploadState'];
type RunOutcome = components['schemas']['RunOutcome'];
type AppealState = components['schemas']['AppealState'];
type ClockReviewState = components['schemas']['ClockReviewState'];

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  const totalTenths = Math.round(ms / 100);
  const tenths = totalTenths % 10;
  const totalSeconds = Math.floor(totalTenths / 10);
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  const body = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${tenths}`;
  return hours > 0 ? `${hours}:${body}` : body;
}

/** 配速按秒/公里展示为 m:ss；缺失或非法值显示占位。 */
export function formatPaceSecPerKm(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return '—';
  }
  const rounded = Math.round(seconds);
  return `${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, '0')}`;
}

export function formatDateTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    dateStyle: 'short',
    timeStyle: 'medium',
  }).format(new Date(ms));
}

export function formatTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

export function formatMsForInput(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return '';
  return (ms / 1000).toFixed(1);
}

/**
 * 核时批准输入使用“秒”录入，允许 1 位小数，也接受 `mm:ss.d` 形式。
 * 返回毫秒整数；非法或非正数返回 null。
 */
export function parseDurationSecondsToMs(raw: string): number | null {
  const trimmed = raw.trim().replace(',', '.');
  if (!trimmed) return null;
  if (trimmed.includes(':')) {
    const parts = trimmed.split(':');
    if (parts.length !== 2) return null;
    const [minutePart, secondPart] = parts;
    if (!/^\d+$/.test(minutePart) || !/^\d{1,2}(\.\d{1,3})?$/.test(secondPart)) return null;
    const seconds = Number(minutePart) * 60 + Number(secondPart);
    return seconds > 0 ? Math.round(seconds * 1000) : null;
  }
  if (!/^\d+(\.\d{1,3})?$/.test(trimmed)) return null;
  const seconds = Number(trimmed);
  return seconds > 0 ? Math.round(seconds * 1000) : null;
}

export function shortenBootId(bootId: string | null | undefined): string {
  if (!bootId) return '—';
  return bootId.length > 16 ? `${bootId.slice(0, 16)}…` : bootId;
}

export const PHASE_LABELS: Record<RunPhase, string> = {
  REGISTERED: '已报名',
  RUNNING: '已起表',
  FINISHING: '已停表',
  SUBMITTED: '已提交',
  CLOSED: '已关闭',
};

export const UPLOAD_STATE_LABELS: Record<UploadState, string> = {
  NONE: '未收到停表回执',
  FINISHING: '已收到停表回执',
  UPLOADING: '照片上传中',
  VERIFYING: '核验中',
  READY: '已出分',
};

export function outcomeText(outcome: RunOutcome | null | undefined): string {
  if (outcome === 'VALID') return '成绩有效';
  if (outcome === 'INVALID') return '成绩无效';
  if (outcome === 'ABANDONED') return '已弃权';
  if (outcome === 'DNF') return '未完赛';
  if (outcome === 'INCOMPLETE_UPLOAD') return '照片未传齐';
  return '未出分';
}

export function outcomeTone(
  outcome: RunOutcome | null | undefined,
): 'neutral' | 'success' | 'warning' | 'danger' {
  if (outcome === 'VALID') return 'success';
  if (outcome === 'INVALID') return 'danger';
  if (outcome === 'ABANDONED' || outcome === 'DNF' || outcome === 'INCOMPLETE_UPLOAD') {
    return 'warning';
  }
  return 'neutral';
}

export const APPEAL_STATE_LABELS: Record<AppealState, string> = {
  NONE: '未确认、未申诉',
  CONFIRMED: '已确认',
  APPEALED: '待仲裁',
  ACCEPTED: '申诉成立',
  REJECTED: '已驳回',
  AUTO_LOCKED: '关赛已锁定',
};

export const CLOCK_REVIEW_LABELS: Record<ClockReviewState, string> = {
  NONE: '无需核时',
  PENDING: '待核时',
  APPROVED: '已核准',
  REJECTED: '核时驳回',
};

export function describeFailure(reason: components['schemas']['ControlFailureReason'] | null | undefined): string {
  if (reason === 'MISSING') return '漏点：未收到该点照片';
  if (reason === 'NOT_PASSED') return '定位和点标符号均未通过核验';
  if (reason === 'OUT_OF_ORDER') return '打卡顺序有误，无法按顺序匹配各点记录';
  return '未通过';
}

export function describeGps(attempt: {
  gps_pass: boolean;
  distance_m?: number | null;
}): string {
  const distance =
    attempt.distance_m === null || attempt.distance_m === undefined
      ? null
      : `${attempt.distance_m.toFixed(1)} m`;
  if (attempt.gps_pass) return distance ? `通过（偏差 ${distance}）` : '通过';
  return distance ? `未通过（偏差 ${distance}）` : '无有效定位';
}

export function describeOcr(attempt: {
  ocr_status: components['schemas']['OcrStatus'];
  ocr_pass: boolean;
  ocr_code?: string | null;
}): string {
  if (attempt.ocr_status === 'SKIPPED_GPS_PASS') return 'GPS 已通过，未执行 OCR';
  if (attempt.ocr_status === 'PENDING') return 'OCR 识别中（含补跑）';
  if (attempt.ocr_status === 'FAILED') return '点标符号识别失败';
  if (attempt.ocr_status === 'DONE') {
    if (attempt.ocr_pass) {
      return attempt.ocr_code ? `识别通过（${attempt.ocr_code}）` : '识别通过';
    }
    return attempt.ocr_code ? `未匹配到正确符号（识别为 ${attempt.ocr_code}）` : '未匹配到正确符号';
  }
  return '—';
}
