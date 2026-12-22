/**
 * W3 Ghost Replay 2–4 人同步回放与 GPX 1.1 导出纯函数。
 * 回放支持「相对起跑」与「真实时间」两种对齐模式；GPX 按分段保留 trkseg 断档结构。
 */
import {
  buildReplayTrack,
  replayFrameAt,
  type ReplayFrame,
  type ReplayTrack,
  type TrackOwnerType,
  type TrackSegmentDetail,
  type TrackSegments,
} from './model';

export const GHOST_MAX_RUNNERS = 4;
export const GHOST_COLORS = ['#a626aa', '#10B981', '#f59e0b', '#3b82f6'] as const;
export type GhostReplayMode = 'relative' | 'realTime';

export interface GhostTrackSource {
  key: string;
  label: string;
  ownerType: TrackOwnerType;
  ownerId: number;
  segments: TrackSegments | null;
}

export interface GhostReplayTrack {
  key: string;
  label: string;
  ownerType: TrackOwnerType;
  ownerId: number;
  color: string;
  replay: ReplayTrack;
  /** 真实时间模式下的起跑偏移（毫秒）；相对模式恒为 0。 */
  startOffsetMs: number;
  wallStartMs: number | null;
}

export interface GhostReplayModel {
  mode: GhostReplayMode;
  durationMs: number;
  tracks: GhostReplayTrack[];
}

export interface GhostFrameEntry {
  key: string;
  label: string;
  color: string;
  frame: ReplayFrame | null;
}

export interface GhostReplayFrame {
  timelineMs: number;
  entries: GhostFrameEntry[];
}

function firstWallClockMs(segments: TrackSegments | null): number | null {
  for (const segment of segments?.segments ?? []) {
    for (const point of segment.points ?? []) {
      if (
        typeof point.captured_at_device === 'number' &&
        Number.isFinite(point.captured_at_device) &&
        point.captured_at_device > 0
      ) {
        return point.captured_at_device;
      }
    }
  }
  return null;
}

export function buildGhostReplay(
  sources: readonly GhostTrackSource[],
  mode: GhostReplayMode = 'relative',
): GhostReplayModel {
  const limited = sources.slice(0, GHOST_MAX_RUNNERS);
  const tracks: GhostReplayTrack[] = limited.map((source, index) => ({
    key: source.key,
    label: source.label,
    ownerType: source.ownerType,
    ownerId: source.ownerId,
    color: GHOST_COLORS[index % GHOST_COLORS.length],
    replay: buildReplayTrack(source.segments),
    startOffsetMs: 0,
    wallStartMs: mode === 'realTime' ? firstWallClockMs(source.segments) : null,
  }));
  if (mode === 'realTime' && tracks.length > 0) {
    const allHaveWallClock = tracks.every((track) => track.wallStartMs !== null);
    if (allHaveWallClock) {
      const origin = Math.min(...tracks.map((track) => track.wallStartMs as number));
      for (const track of tracks) {
        track.startOffsetMs = Math.max(0, (track.wallStartMs as number) - origin);
      }
    }
  }
  const durationMs = tracks.reduce(
    (max, track) => Math.max(max, track.startOffsetMs + track.replay.playbackDurationMs),
    0,
  );
  return { mode, durationMs, tracks };
}

/** 取全局回放时间轴上的多人帧；真实时间模式下未起跑的选手返回 frame=null。 */
export function ghostFrameAt(model: GhostReplayModel, timelineMs: number): GhostReplayFrame {
  const safeTimeline = Number.isFinite(timelineMs) ? timelineMs : 0;
  const clamped = Math.max(0, Math.min(safeTimeline, model.durationMs));
  const entries: GhostFrameEntry[] = model.tracks.map((track) => {
    const local = clamped - track.startOffsetMs;
    if (model.mode === 'realTime' && local < 0) {
      return { key: track.key, label: track.label, color: track.color, frame: null };
    }
    return {
      key: track.key,
      label: track.label,
      color: track.color,
      frame: replayFrameAt(track.replay, model.mode === 'realTime' ? local : clamped),
    };
  });
  return { timelineMs: clamped, entries };
}

export interface GpxTrackInput {
  name: string;
  segments: readonly TrackSegmentDetail[] | null | undefined;
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function formatCoordinate(value: number): string {
  return value.toFixed(7);
}

/** 生成 GPX 1.1 XML（WGS-84 坐标，保留每个分段为独立 trkseg 以示断档）。 */
export function buildGpx(
  tracks: readonly GpxTrackInput[],
  options: { name?: string; generatedAtMs?: number } = {},
): string {
  const documentName = options.name ?? '定向越野教练分析轨迹';
  const generatedAt =
    typeof options.generatedAtMs === 'number' && Number.isFinite(options.generatedAtMs)
      ? new Date(options.generatedAtMs)
      : null;
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="Orienteering Web Coach Analysis" xmlns="http://www.topografix.com/GPX/1/1">',
    '  <metadata>',
    `    <name>${escapeXml(documentName)}</name>`,
  ];
  if (generatedAt && !Number.isNaN(generatedAt.getTime())) {
    lines.push(`    <time>${generatedAt.toISOString()}</time>`);
  }
  lines.push('  </metadata>');
  for (const track of tracks) {
    lines.push('  <trk>', `    <name>${escapeXml(track.name)}</name>`);
    for (const segment of track.segments ?? []) {
      const points = segment.points ?? [];
      if (points.length === 0) continue;
      lines.push('    <trkseg>');
      for (const point of points) {
        if (
          typeof point.lat_wgs84 !== 'number' ||
          !Number.isFinite(point.lat_wgs84) ||
          typeof point.lng_wgs84 !== 'number' ||
          !Number.isFinite(point.lng_wgs84)
        ) {
          continue;
        }
        const attributes = `lat="${formatCoordinate(point.lat_wgs84)}" lon="${formatCoordinate(point.lng_wgs84)}"`;
        if (
          typeof point.captured_at_device === 'number' &&
          Number.isFinite(point.captured_at_device) &&
          point.captured_at_device > 0
        ) {
          const capturedAt = new Date(point.captured_at_device);
          if (!Number.isNaN(capturedAt.getTime())) {
            lines.push(`      <trkpt ${attributes}>`);
            lines.push(`        <time>${capturedAt.toISOString()}</time>`);
            lines.push('      </trkpt>');
            continue;
          }
        }
        lines.push(`      <trkpt ${attributes} />`);
      }
      lines.push('    </trkseg>');
    }
    lines.push('  </trk>');
  }
  lines.push('</gpx>');
  return `${lines.join('\n')}\n`;
}
