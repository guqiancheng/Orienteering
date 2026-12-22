import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  advanceSimulationSnapshot,
  createPromptToneEngine,
  createSimulationSnapshot,
  detectTelemetryTransition,
  PROMPT_TONE_DEFAULT_ENABLED,
  shouldPollTelemetrySnapshot,
  SIMULATION_TOTAL_RUNNERS,
  TelemetryBento,
} from '../../../src/web/pages/TelemetryBento';

function renderTelemetry(): string {
  return renderToStaticMarkup(<TelemetryBento eventId={7} />);
}

function buttonTagFor(html: string, testId: string): string {
  const pattern = new RegExp(`<button\\b[^>]*data-testid="${testId}"[^>]*>`);
  const match = html.match(pattern);
  expect(match, `missing button ${testId}`).not.toBeNull();
  return match![0];
}

function createFakeAudioContext() {
  const oscillator = {
    type: 'sine',
    frequency: { setValueAtTime: vi.fn() },
    connect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
  };
  const gain = {
    gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
    connect: vi.fn(),
  };
  const context = {
    currentTime: 2,
    state: 'suspended',
    destination: {},
    resume: vi.fn(() => Promise.resolve()),
    close: vi.fn(() => Promise.resolve()),
    createOscillator: vi.fn(() => oscillator),
    createGain: vi.fn(() => gain),
  };
  return { context, oscillator, gain };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('telemetry controls and defaults', () => {
  it('renders big-screen, simulation and default-muted sound controls without network access', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const html = renderTelemetry();
    expect(html).toContain('data-testid="telemetry-bento"');
    expect(html).toContain('现场大屏模式');
    expect(html).toContain('模拟演练');
    expect(html).toContain('提示音：关');
    expect(html).toContain('待核时人数');
    expect(html).not.toContain('模拟演练 · 非真实数据');
    expect(buttonTagFor(html, 'telemetry-sound-toggle')).toContain('aria-pressed="false"');
    expect(buttonTagFor(html, 'telemetry-simulation-toggle')).toContain('aria-pressed="false"');
    expect(buttonTagFor(html, 'telemetry-big-screen-toggle')).toContain('aria-pressed="false"');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('isolated simulation drill', () => {
  it('generates a complete local snapshot and advances without any network call', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const now = 1_700_000_000_000;

    const first = createSimulationSnapshot(now, 0);
    expect(first.tick).toBe(0);
    expect(first.summary.total_runners).toBe(SIMULATION_TOTAL_RUNNERS);
    expect(first.summary.finished_runners).toBe(6);
    expect(first.summary.active_runners + first.summary.finished_runners).toBe(
      SIMULATION_TOTAL_RUNNERS,
    );
    expect(first.feed.entries).toHaveLength(4);
    expect(first.feed.entries.map((entry) => entry.id)).toEqual([
      'sim-finish-6',
      'sim-finish-5',
      'sim-finish-4',
      'sim-finish-3',
    ]);
    expect(first.feed.entries[0].occurred_at).toBe(now);
    expect(first.runs).toHaveLength(6);
    expect(first.runs?.map((run) => run.rank)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(first.summary.pending_appeals).toHaveLength(1);
    expect(first.summary.pending_appeals_count).toBe(1);
    expect(first.summary.pending_clock_reviews_count).toBe(1);

    const second = advanceSimulationSnapshot(first, now + 2_500);
    expect(second.tick).toBe(1);
    expect(second.summary.finished_runners).toBe(7);
    expect(second.summary.active_runners).toBe(SIMULATION_TOTAL_RUNNERS - 7);
    expect(second.feed.entries[0].id).toBe('sim-finish-7');
    expect(second.feed.entries[0].occurred_at).toBe(now + 2_500);
    expect(detectTelemetryTransition(first, second)).toEqual({
      newFinishCount: 1,
      newAppealCount: 0,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('caps simulated finishers and keeps ranks monotonic', () => {
    const capped = createSimulationSnapshot(1_700_000_000_000, 100);
    expect(capped.summary.finished_runners).toBe(SIMULATION_TOTAL_RUNNERS);
    expect(capped.summary.active_runners).toBe(0);
    expect(capped.runs).toHaveLength(SIMULATION_TOTAL_RUNNERS);
    expect(advanceSimulationSnapshot(capped).summary.finished_runners).toBe(
      SIMULATION_TOTAL_RUNNERS,
    );
  });

  it('never polls when simulated, hidden or already pending', () => {
    expect(
      shouldPollTelemetrySnapshot({ simulated: false, hidden: false, pending: false }),
    ).toBe(true);
    expect(
      shouldPollTelemetrySnapshot({ simulated: true, hidden: false, pending: false }),
    ).toBe(false);
    expect(
      shouldPollTelemetrySnapshot({ simulated: true, hidden: true, pending: false }),
    ).toBe(false);
    expect(
      shouldPollTelemetrySnapshot({ simulated: false, hidden: true, pending: false }),
    ).toBe(false);
    expect(
      shouldPollTelemetrySnapshot({ simulated: false, hidden: false, pending: true }),
    ).toBe(false);
  });

  it('detects only new telemetry items after the initial baseline', () => {
    const base = createSimulationSnapshot(1_700_000_000_000, 0);
    expect(detectTelemetryTransition(null, base)).toEqual({
      newFinishCount: 0,
      newAppealCount: 0,
    });
    expect(detectTelemetryTransition(base, base)).toEqual({
      newFinishCount: 0,
      newAppealCount: 0,
    });

    const withAppeal = {
      ...base,
      summary: {
        ...base.summary,
        pending_appeals: [
          ...base.summary.pending_appeals,
          { run_id: 99999, bib: '099', player_name: '新申诉选手' },
        ],
      },
    };
    expect(detectTelemetryTransition(base, withAppeal)).toEqual({
      newFinishCount: 0,
      newAppealCount: 1,
    });
  });
});

describe('Web Audio prompt tone engine', () => {
  it('is muted by default and does not create an AudioContext until enabled', () => {
    expect(PROMPT_TONE_DEFAULT_ENABLED).toBe(false);
    const fake = createFakeAudioContext();
    const factory = vi.fn(() => fake.context as unknown as AudioContext);
    const engine = createPromptToneEngine(factory);

    expect(engine.enabled).toBe(false);
    expect(factory).not.toHaveBeenCalled();
    expect(engine.play('finish')).toBe(false);
    expect(engine.play('appeal')).toBe(false);
    expect(factory).not.toHaveBeenCalled();
  });

  it('synthesises finish and appeal tones only after enabling and releases on dispose', () => {
    const fake = createFakeAudioContext();
    const factory = vi.fn(() => fake.context as unknown as AudioContext);
    const engine = createPromptToneEngine(factory);

    engine.setEnabled(true);
    expect(engine.enabled).toBe(true);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(fake.context.resume).toHaveBeenCalled();

    expect(engine.play('finish')).toBe(true);
    expect(fake.context.createOscillator).toHaveBeenCalledTimes(2);
    expect(fake.context.createGain).toHaveBeenCalledTimes(2);
    expect(fake.oscillator.start).toHaveBeenCalledTimes(2);
    expect(fake.oscillator.stop).toHaveBeenCalledTimes(2);
    expect(fake.oscillator.frequency.setValueAtTime).toHaveBeenCalledWith(880, 2);
    expect(fake.oscillator.frequency.setValueAtTime).toHaveBeenCalledWith(1318.51, 2.14);
    expect(fake.gain.gain.exponentialRampToValueAtTime).toHaveBeenCalled();

    expect(engine.play('appeal')).toBe(true);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(fake.context.createOscillator).toHaveBeenCalledTimes(4);

    engine.setEnabled(false);
    expect(engine.enabled).toBe(false);
    expect(fake.context.close).toHaveBeenCalledTimes(1);
    expect(engine.play('finish')).toBe(false);
    expect(fake.context.createOscillator).toHaveBeenCalledTimes(4);

    engine.setEnabled(true);
    expect(factory).toHaveBeenCalledTimes(2);
    engine.dispose();
    expect(engine.enabled).toBe(false);
    expect(fake.context.close).toHaveBeenCalledTimes(2);
  });

  it('stays silent without throwing when Web Audio is unavailable or broken', () => {
    const throwFactory = vi.fn(() => {
      throw new Error('AudioContext blocked');
    });
    const broken = createPromptToneEngine(throwFactory);
    expect(() => broken.setEnabled(true)).not.toThrow();
    expect(broken.play('finish')).toBe(false);

    const missing = createPromptToneEngine(() => null);
    missing.setEnabled(true);
    expect(missing.play('appeal')).toBe(false);
    expect(() => missing.dispose()).not.toThrow();
  });
});
