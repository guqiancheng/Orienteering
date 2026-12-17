import { describe, expect, it } from 'vitest';
import { formatTelemetryPace } from '../../src/web/pages/TelemetryBento';

describe('telemetry pace display', () => {
  it('keeps unknown pace distinct and carries rounded seconds into minutes', () => {
    expect(formatTelemetryPace(null)).toBe('—');
    expect(formatTelemetryPace(359.8)).toBe('6:00');
    expect(formatTelemetryPace(305.2)).toBe('5:05');
  });
});
