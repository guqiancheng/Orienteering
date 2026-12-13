import type { CompassAvailability, CompassReading } from '../native/compass';
import { padDeg, type BearingGuidance } from './math';

export type CompassWarningKind =
  | 'unavailable'
  | 'failed'
  | 'tilt'
  | 'stale'
  | 'calibrate'
  | 'magnetic'
  | null;

export interface CompassWarning {
  kind: CompassWarningKind;
  text: string;
}

const NO_WARNING: CompassWarning = { kind: null, text: '' };

/**
 * Single warning line for the card. Order matters: a missing sensor beats a
 * pose problem, a pose problem beats a stale reading, and the magnetic-north
 * hint is only shown when nothing else is wrong.
 */
export function resolveCompassWarning(
  reading: CompassReading | null | undefined,
  availability: CompassAvailability | null | undefined,
): CompassWarning {
  if (availability && !availability.available) {
    return { kind: 'unavailable', text: '当前设备没有可用的指南针传感器，请使用实体指北针。' };
  }
  if (!reading) return NO_WARNING;
  if (reading.error === 'START_FAILED') {
    return {
      kind: 'failed',
      text: '指南针启动失败，方向判断已暂停。请收起后重新展开；仍失败请重新打开应用。',
    };
  }
  if (reading.tiltTooSteep) {
    return { kind: 'tilt', text: '手机倾斜过大（>60°），已暂停方向判断，请稍微放平。' };
  }
  if (reading.stale || !reading.headingValid) {
    return { kind: 'stale', text: '读数已过期或暂不可用，方向判断已暂停。' };
  }
  if (reading.accuracy === 'low' || reading.accuracy === 'unreliable') {
    return { kind: 'calibrate', text: '磁场受干扰：请取下磁吸壳、远离金属，手持画 8 字校准。' };
  }
  if (reading.northMode !== 'true') {
    return {
      kind: 'magnetic',
      text: '暂未获定位，当前显示磁北（与纸质图正北可能差数度）。',
    };
  }
  return NO_WARNING;
}

export type LockStatusTone = 'neutral' | 'ok' | 'warn' | 'paused';

export interface LockStatus {
  text: string;
  tone: LockStatusTone;
}

/** Status line under the degree readout, covering unlocked / locked / paused states. */
export function describeLockStatus(
  guidance: BearingGuidance | null,
  canLock: boolean,
): LockStatus {
  if (!guidance) {
    return canLock
      ? { text: '未锁定 · 正上方即手机朝向', tone: 'neutral' }
      : { text: '读数暂不可靠 · 恢复后可锁定方向', tone: 'paused' };
  }
  const target = padDeg(guidance.targetDeg);
  if (guidance.kind === 'paused') {
    return { text: `已锁 ${target} · 姿态/精度恢复后继续纠偏`, tone: 'paused' };
  }
  if (guidance.kind === 'aligned') {
    return { text: `方向对准（目标 ${target}）`, tone: 'ok' };
  }
  if (guidance.kind === 'left') {
    return { text: `向左转 ${guidance.degrees}°（目标 ${target}）`, tone: 'warn' };
  }
  return { text: `向右转 ${guidance.degrees}°（目标 ${target}）`, tone: 'warn' };
}

export function describeAccuracy(reading: CompassReading | null | undefined): string {
  if (!reading) return '传感器未启动';
  if (reading.accuracy === 'high') return '精度高';
  if (reading.accuracy === 'medium') return '精度中';
  return '需校准';
}
