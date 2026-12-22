/**
 * Planar metric difficulty and style diagnosis for a course draft.
 *
 * Only straight-line Haversine distances over the GCJ-02 coordinates are used;
 * elevation, vegetation, ground obstacles and map scale are not available to
 * the online course editor, so the card labels its result as planar metric.
 */

import { formatDistanceM, type CourseMetrics, type CourseModel } from './model';

export type CourseStyleKey =
  | 'PENDING'
  | 'HUNDRED_TECHNICAL'
  | 'SHORT_TECHNICAL'
  | 'MIDDLE_BALANCED'
  | 'LONG_ENDURANCE';

export type CourseDifficultyKey = 'PENDING' | 'ROOKIE' | 'INTERMEDIATE' | 'CHALLENGE' | 'ELITE';

export interface CourseDiagnosis {
  ready: boolean;
  styleKey: CourseStyleKey;
  styleLabel: string;
  styleHint: string;
  difficultyKey: CourseDifficultyKey;
  difficultyLabel: string;
  difficultyScore: number;
  controlCount: number;
  legCount: number;
  totalDistanceM: number;
  averageLegM: number;
  longestLegM: number;
  shortestLegM: number;
  metersPerControl: number;
  controlsPerKm: number;
  overlapCount: number;
  reasons: string[];
}

const STYLE_DEFINITIONS: Record<Exclude<CourseStyleKey, 'PENDING'>, { label: string; hint: string }> = {
  HUNDRED_TECHNICAL: {
    label: '百米高密技术型',
    hint: '赛程短、布点密集，以连续读图和快速转点为主。',
  },
  SHORT_TECHNICAL: {
    label: '短距技术型',
    hint: '短距离高频布点，考验连续定向与路线选择。',
  },
  MIDDLE_BALANCED: {
    label: '中距均衡型',
    hint: '距离与点标密度均衡，兼顾体能与导航。',
  },
  LONG_ENDURANCE: {
    label: '长距耐力型',
    hint: '赛程较长、点间距离偏大，更考验体能分配与长距离定向。',
  },
};

function classifyStyle(
  totalDistanceM: number,
  metersPerControl: number,
  averageLegM: number,
): Exclude<CourseStyleKey, 'PENDING'> {
  if (totalDistanceM <= 600) return 'HUNDRED_TECHNICAL';
  const dense = metersPerControl <= 220 || averageLegM <= 150;
  if (dense && totalDistanceM <= 4500) return 'SHORT_TECHNICAL';
  if (totalDistanceM < 6000) return 'MIDDLE_BALANCED';
  return 'LONG_ENDURANCE';
}

function classifyDifficulty(score: number): { key: CourseDifficultyKey; label: string } {
  if (score < 25) return { key: 'ROOKIE', label: '入门' };
  if (score < 50) return { key: 'INTERMEDIATE', label: '进阶' };
  if (score < 75) return { key: 'CHALLENGE', label: '挑战' };
  return { key: 'ELITE', label: '精英' };
}

function pendingDiagnosis(model: CourseModel, metrics: CourseMetrics): CourseDiagnosis {
  const controlCount = model.controls.length;
  return {
    ready: false,
    styleKey: 'PENDING',
    styleLabel: '待补全',
    styleHint:
      controlCount === 0
        ? '至少添加 1 个打卡点并形成路段后生成诊断。'
        : '起点、打卡点或终点之间形成至少 1 段路线后生成诊断。',
    difficultyKey: 'PENDING',
    difficultyLabel: '待诊断',
    difficultyScore: 0,
    controlCount,
    legCount: metrics.legs.length,
    totalDistanceM: metrics.totalDistanceM,
    averageLegM: 0,
    longestLegM: 0,
    shortestLegM: 0,
    metersPerControl: 0,
    controlsPerKm: 0,
    overlapCount: metrics.overlaps.length,
    reasons: [],
  };
}

export function diagnoseCourse(model: CourseModel, metrics: CourseMetrics): CourseDiagnosis {
  if (model.controls.length === 0 || metrics.legs.length === 0) {
    return pendingDiagnosis(model, metrics);
  }

  const controlCount = model.controls.length;
  const legDistances = metrics.legs.map((leg) => leg.distanceM);
  const legCount = legDistances.length;
  const totalDistanceM = metrics.totalDistanceM;
  const averageLegM = totalDistanceM / legCount;
  const longestLegM = Math.max(...legDistances);
  const shortestLegM = Math.min(...legDistances);
  const metersPerControl = totalDistanceM / controlCount;
  const controlsPerKm = totalDistanceM > 0 ? (controlCount / totalDistanceM) * 1000 : 0;

  const score = Math.round(
    Math.min(
      100,
      Math.min(35, totalDistanceM / 160) +
        Math.min(25, controlCount * 1.4) +
        Math.min(15, controlsPerKm * 2.5) +
        Math.min(15, longestLegM / 80),
    ),
  );
  const styleKey = classifyStyle(totalDistanceM, metersPerControl, averageLegM);
  const style = STYLE_DEFINITIONS[styleKey];
  const difficulty = classifyDifficulty(score);

  const reasons = [
    `平面米制：总长 ${formatDistanceM(totalDistanceM)}，${controlCount} 个打卡点，平均段距 ${formatDistanceM(averageLegM)}。`,
    `点标密度 ${controlsPerKm.toFixed(1)} 个/km，最长段 ${formatDistanceM(longestLegM)}，最短段 ${formatDistanceM(shortestLegM)}。`,
    style.hint,
  ];
  if (metrics.overlaps.length > 0) {
    reasons.push(`有 ${metrics.overlaps.length} 处相邻容许圆重叠，建议拉开相邻点位距离或复核容许半径。`);
  }

  return {
    ready: true,
    styleKey,
    styleLabel: style.label,
    styleHint: style.hint,
    difficultyKey: difficulty.key,
    difficultyLabel: difficulty.label,
    difficultyScore: score,
    controlCount,
    legCount,
    totalDistanceM,
    averageLegM,
    longestLegM,
    shortestLegM,
    metersPerControl,
    controlsPerKm,
    overlapCount: metrics.overlaps.length,
    reasons,
  };
}
