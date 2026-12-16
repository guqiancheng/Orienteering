import type { components } from '../../shared/api/schema';
import { formatDistanceM } from '../course-editor/model';

type ArtifactName = components['schemas']['ArtifactName'];
type EventStatus = components['schemas']['EventStatus'];

export const STATUS_LABELS: Record<EventStatus, string> = {
  DRAFT: '草稿',
  PUBLISHED: '已发布',
  ENDED: '已结束',
};

export function statusTone(status: EventStatus): 'neutral' | 'success' | 'warning' {
  if (status === 'PUBLISHED') return 'success';
  if (status === 'ENDED') return 'neutral';
  return 'warning';
}

export function statusPulseTone(status: EventStatus): 'warning' | 'success' | 'idle' {
  if (status === 'PUBLISHED') return 'success';
  if (status === 'ENDED') return 'idle';
  return 'warning';
}

export const ARTIFACT_ORDER: readonly ArtifactName[] = [
  'map_player.png',
  'map_player.pdf',
  'map_staff.png',
  'map_staff.pdf',
  'cards.pdf',
  'join_qr.png',
];

export const ARTIFACT_LABELS: Record<ArtifactName, string> = {
  'map_player.png': '选手比赛地图（PNG）',
  'map_player.pdf': '选手比赛地图（PDF）',
  'map_staff.png': '工作人员布点图（PNG）',
  'map_staff.pdf': '工作人员布点图（PDF）',
  'cards.pdf': '点标卡片打印页（PDF）',
  'join_qr.png': '赛事二维码（PNG）',
};

export function formatTimestamp(ms?: number | null): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(ms),
  );
}

export function formatMeters(meters?: number | null): string {
  if (meters === null || meters === undefined) return '—';
  return formatDistanceM(meters);
}
