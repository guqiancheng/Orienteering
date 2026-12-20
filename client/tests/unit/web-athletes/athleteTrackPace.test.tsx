import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  MiniPaceChart,
  PACE_COLOR_FALLBACK,
  PACE_COLOR_FAST,
  PACE_COLOR_MID,
  PACE_COLOR_SLOW,
  PersonalTrackCanvas,
  RecordReplayControls,
  computeTrackPaceProfile,
  formatInstantPace,
  speedToPaceColor,
} from '../../../src/web/pages/AthleteRecordDetailPage';
import { buildReplayTrack, replayFrameAt, type ReplayTrack } from '../../../src/web/analysis';

function makeTrack(
  points: Array<{
    lng: number;
    lat: number;
    chainElapsedMs: number;
    chainIndex?: number;
    gapBefore?: boolean;
  }>,
): ReplayTrack {
  const mapped = points.map((p, i) => ({
    lngWgs84: p.lng,
    latWgs84: p.lat,
    elapsedMs: p.chainElapsedMs,
    sourceAbsoluteMs: p.chainElapsedMs,
    chainIndex: p.chainIndex ?? 0,
    chainElapsedMs: p.chainElapsedMs,
    timelineMs: i * 1000,
    segmentIndex: 0,
    segmentKey: 'seg-1',
    startBootId: 'boot-1',
    gapBefore: p.gapBefore ?? false,
    gapReason: p.gapBefore ? 'GAP' : null,
    missingKeysBefore: [],
  }));
  const last = mapped[mapped.length - 1];
  return {
    points: mapped,
    segmentCount: 1,
    expectedCount: 1,
    uploadedKeys: ['seg-1'],
    missingKeys: [],
    leadingMissingKeys: [],
    gaps: [],
    gapDetails: [],
    chains: [],
    durationMs: last ? last.chainElapsedMs : 0,
    playbackDurationMs: last ? last.timelineMs : 0,
    totalDistanceM: 1200,
  };
}

describe('athlete track pace helpers', () => {
  it('handles empty, single-point, and zero-dt tracks without NaN or Infinity', () => {
    const empty = computeTrackPaceProfile(buildReplayTrack(null));
    expect(empty.hasValidPace).toBe(false);
    expect(empty.samples).toEqual([]);

    const single = computeTrackPaceProfile(
      makeTrack([{ lng: 116.3, lat: 39.9, chainElapsedMs: 0 }]),
    );
    expect(single.hasValidPace).toBe(false);
    expect(single.samples[0].speedMps).toBeNull();
    expect(single.samples[0].cumulativeDistanceM).toBe(0);

    const zeroDt = computeTrackPaceProfile(
      makeTrack([
        { lng: 116.3, lat: 39.9, chainElapsedMs: 1000 },
        { lng: 116.301, lat: 39.9, chainElapsedMs: 1000 },
      ]),
    );
    expect(zeroDt.hasValidPace).toBe(false);
    expect(zeroDt.samples[1].speedMps).toBeNull();
  });

  it('computes smoothed speeds within a chain and ignores cross-chain jumps', () => {
    const track = makeTrack([
      { lng: 116.3, lat: 39.9, chainElapsedMs: 0, chainIndex: 0 },
      { lng: 116.30005, lat: 39.9, chainElapsedMs: 1000, chainIndex: 0 },
      { lng: 116.3001, lat: 39.9, chainElapsedMs: 2000, chainIndex: 0 },
      { lng: 116.30015, lat: 39.9, chainElapsedMs: 3000, chainIndex: 0 },
      { lng: 116.3002, lat: 39.9, chainElapsedMs: 4000, chainIndex: 0 },
      // 跨链大跳跃：不应计入速度与距离
      { lng: 116.4, lat: 39.95, chainElapsedMs: 0, chainIndex: 1, gapBefore: true },
      { lng: 116.40002, lat: 39.95, chainElapsedMs: 10000, chainIndex: 1 },
    ]);
    const profile = computeTrackPaceProfile(track, 5);
    expect(profile.hasValidPace).toBe(true);
    expect(profile.samples[5].speedMps).toBeNull();
    expect(profile.samples[5].cumulativeDistanceM).toBeCloseTo(
      profile.samples[4].cumulativeDistanceM,
      6,
    );
    expect(profile.samples[2].speedMps).not.toBeNull();
    expect(Number.isFinite(profile.samples[2].speedMps)).toBe(true);
    expect(profile.samples[6].speedMps!).toBeLessThan(profile.samples[2].speedMps!);
  });

  it('maps speeds to green/amber/red scale and formats instant pace', () => {
    const profile = {
      samples: [],
      hasValidPace: true,
      fastThresholdMps: 3.5,
      midThresholdMps: 2.5,
      slowRefMps: 1.5,
    };
    expect(speedToPaceColor(4.0, profile)).toBe(PACE_COLOR_FAST);
    expect(speedToPaceColor(3.0, profile)).toBe(PACE_COLOR_MID);
    expect(speedToPaceColor(2.0, profile)).toBe(PACE_COLOR_SLOW);
    expect(speedToPaceColor(0.2, profile)).toBe(PACE_COLOR_SLOW);
    expect(speedToPaceColor(null, profile)).toBe(PACE_COLOR_FALLBACK);
    expect(speedToPaceColor(3.0, { ...profile, hasValidPace: false })).toBe(PACE_COLOR_FALLBACK);

    expect(formatInstantPace(null)).toBe('—');
    expect(formatInstantPace(Number.NaN)).toBe('—');
    expect(formatInstantPace(0.2)).toBe('停顿');
    expect(formatInstantPace(1000 / 432)).toBe('7:12 /km');
  });

  it('renders pace legend, mini chart, and live readouts for valid pace tracks', () => {
    const track = makeTrack([
      { lng: 116.3, lat: 39.9, chainElapsedMs: 0 },
      { lng: 116.30005, lat: 39.9, chainElapsedMs: 2000 },
      { lng: 116.3001, lat: 39.9, chainElapsedMs: 4000 },
      { lng: 116.30015, lat: 39.9, chainElapsedMs: 5000 },
    ]);
    const profile = computeTrackPaceProfile(track);
    const frame = replayFrameAt(track, 2000);

    const canvasHtml = renderToStaticMarkup(
      <PersonalTrackCanvas
        replay={track}
        frame={frame}
        checkpoints={[]}
        stops={[]}
        paceProfile={profile}
      />,
    );
    expect(canvasHtml).toContain('personal-track-pace-legend');
    expect(canvasHtml).toContain('data-pace-color=');

    const controlsHtml = renderToStaticMarkup(
      <RecordReplayControls
        replay={track}
        frame={frame}
        playing={false}
        speed={4}
        playbackMs={2000}
        paceProfile={profile}
        onToggle={() => undefined}
        onReset={() => undefined}
        onSpeedChange={() => undefined}
        onScrub={() => undefined}
      />,
    );
    expect(controlsHtml).toContain('mini-pace-chart');
    expect(controlsHtml).toContain('record-replay-pace');
    expect(controlsHtml).toContain('record-replay-distance');
    expect(controlsHtml).toContain('km');

    const emptyChartHtml = renderToStaticMarkup(
      <MiniPaceChart
        replay={makeTrack([{ lng: 116.3, lat: 39.9, chainElapsedMs: 0 }])}
        paceProfile={computeTrackPaceProfile(
          makeTrack([{ lng: 116.3, lat: 39.9, chainElapsedMs: 0 }]),
        )}
        playbackMs={0}
        onScrub={() => undefined}
      />,
    );
    expect(emptyChartHtml).toBe('');
  });

  it('keeps pace-colored polyline edges continuous when points exceed 4000 (drawStep >= 2)', () => {
    const n = 4001;
    const points = Array.from({ length: n }, (_, i) => ({
      lng: 116.3 + i * 0.00001,
      lat: 39.9 + (i % 50) * 0.000002,
      chainElapsedMs: i * 1000,
    }));
    const track = makeTrack(points);
    const profile = computeTrackPaceProfile(track);
    const html = renderToStaticMarkup(
      <PersonalTrackCanvas
        replay={track}
        frame={replayFrameAt(track, 0)}
        checkpoints={[]}
        stops={[]}
        paceProfile={profile}
      />,
    );
    const matches = [...html.matchAll(/data-pace-color="[^"]+"\s+points="([^"]+)"/g)];
    expect(matches.length).toBeGreaterThan(0);

    const drawStep = Math.max(1, Math.ceil(n / 4000));
    const expectedSampledCount = Math.ceil(n / drawStep) + ((n - 1) % drawStep !== 0 ? 1 : 0);
    const expectedEdges = expectedSampledCount - 1;

    let drawnEdges = 0;
    let prevEndCoord: string | null = null;
    for (const match of matches) {
      const coords = match[1].trim().split(/\s+/);
      expect(coords.length).toBeGreaterThanOrEqual(2);
      if (prevEndCoord !== null) {
        expect(coords[0]).toBe(prevEndCoord);
      }
      drawnEdges += coords.length - 1;
      prevEndCoord = coords[coords.length - 1];
    }
    expect(drawnEdges).toBe(expectedEdges);
  });
});
