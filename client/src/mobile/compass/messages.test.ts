import { describe, expect, it } from 'vitest';
import type { CompassAvailability, CompassReading } from '../native/compass';
import { canLockFromReading } from './bearingLock';
import { bearingGuidance } from './math';
import { describeAccuracy, describeLockStatus, resolveCompassWarning } from './messages';

function reading(overrides: Partial<CompassReading> = {}): CompassReading {
  return {
    timestamp: 1,
    generation: 1,
    mode: 'rotation-vector',
    screenRotation: 0,
    accuracy: 'high',
    reliable: true,
    headingValid: true,
    stale: false,
    tiltTooSteep: false,
    tiltDeg: 2,
    magneticHeading: 38,
    trueHeading: null,
    northMode: 'magnetic',
    declinationDeg: null,
    error: null,
    ...overrides,
  };
}

const AVAILABLE: CompassAvailability = {
  available: true,
  mode: 'rotation-vector',
  hasRotationVector: true,
  hasAccelerometer: true,
  hasMagnetometer: true,
};

describe('resolveCompassWarning', () => {
  it('reports a device without a compass sensor first', () => {
    const warning = resolveCompassWarning(reading({ tiltTooSteep: true }), {
      ...AVAILABLE,
      available: false,
      mode: 'unavailable',
    });
    expect(warning.kind).toBe('unavailable');
    expect(warning.text).toContain('实体指北针');
  });

  it('prefers tilt over stale, stale over calibration and calibration over the magnetic hint', () => {
    expect(
      resolveCompassWarning(reading({ tiltTooSteep: true, stale: true, accuracy: 'low' }), AVAILABLE)
        .kind,
    ).toBe('tilt');
    expect(resolveCompassWarning(reading({ stale: true, accuracy: 'low' }), AVAILABLE).kind).toBe(
      'stale',
    );
    expect(resolveCompassWarning(reading({ accuracy: 'low' }), AVAILABLE).kind).toBe('calibrate');
    expect(resolveCompassWarning(reading(), AVAILABLE).kind).toBe('magnetic');
  });

  it('stays silent on a healthy true-north reading and before the first sample', () => {
    expect(
      resolveCompassWarning(reading({ northMode: 'true', declinationDeg: -5 }), AVAILABLE),
    ).toEqual({ kind: null, text: '' });
    expect(resolveCompassWarning(null, AVAILABLE)).toEqual({ kind: null, text: '' });
  });

  it('reports a failed start instead of leaving the card silent', () => {
    const warning = resolveCompassWarning(
      reading({ reliable: false, headingValid: false, stale: true, error: 'START_FAILED' }),
      AVAILABLE,
    );
    expect(warning.kind).toBe('failed');
    expect(warning.text).toContain('启动失败');
  });

  it('explains a retracted direction and keeps the other states consistent', () => {
    // Stop / pause / expired-stream retraction: no direction is shown, nothing can be locked.
    for (const error of ['STOPPED', 'PAUSED', 'STALE', 'NO_SAMPLE']) {
      const warning = resolveCompassWarning(
        reading({ reliable: false, headingValid: false, stale: true, error }),
        AVAILABLE,
      );
      expect(warning.kind).toBe('stale');
      expect(describeLockStatus(bearingGuidance(Number.NaN, 38, false), false).tone).toBe('paused');
      expect(canLockFromReading(reading({ reliable: false, headingValid: false }))).toBe(false);
    }
  });
});

describe('describeLockStatus', () => {
  it('explains the unlocked state and blocks locking while unreliable', () => {
    expect(describeLockStatus(null, true)).toMatchObject({ tone: 'neutral' });
    expect(describeLockStatus(null, false)).toMatchObject({ tone: 'paused' });
  });

  it('renders the correction prompts and the paused state with the target', () => {
    expect(
      describeLockStatus({ kind: 'aligned', degrees: 3, targetDeg: 38 }, true),
    ).toMatchObject({ tone: 'ok', text: '方向对准（目标 038°）' });
    expect(describeLockStatus({ kind: 'left', degrees: 25, targetDeg: 5 }, true)).toMatchObject({
      tone: 'warn',
      text: '向左转 25°（目标 005°）',
    });
    expect(describeLockStatus({ kind: 'right', degrees: 25, targetDeg: 355 }, true)).toMatchObject({
      tone: 'warn',
      text: '向右转 25°（目标 355°）',
    });
    expect(describeLockStatus({ kind: 'paused', degrees: 0, targetDeg: 120 }, false)).toMatchObject({
      tone: 'paused',
      text: '已锁 120° · 姿态/精度恢复后继续纠偏',
    });
  });
});

describe('describeAccuracy', () => {
  it('labels the sensor accuracy and the not-started state', () => {
    expect(describeAccuracy(reading())).toBe('精度高');
    expect(describeAccuracy(reading({ accuracy: 'medium' }))).toBe('精度中');
    expect(describeAccuracy(reading({ accuracy: 'low' }))).toBe('需校准');
    expect(describeAccuracy(null)).toBe('传感器未启动');
  });
});
