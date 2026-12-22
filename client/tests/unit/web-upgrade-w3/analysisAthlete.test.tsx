import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { components } from '../../../src/shared/api/schema';
import type { AthleteRunSummary } from '../../../src/web/pages/adminApi';
import {
  buildGhostReplay,
  buildGpx,
  ghostFrameAt,
  GHOST_MAX_RUNNERS,
  toAnalysisTimeQuery,
  type GhostTrackSource,
  type TrackSegments,
} from '../../../src/web/analysis';
import {
  MistakeRadar,
  PaceCard,
  SplitMatrixTable,
  buildMistakeRadar,
  buildSplitMatrix,
  buildSplitsCsv,
} from '../../../src/web/pages/HistoryPage';
import {
  ActivityHeatCalendar,
  AthleteHonorPanel,
  buildActivityCalendar,
  buildActivityCalendarYearOptions,
  shanghaiDateKey,
} from '../../../src/web/pages/AthleteHistoryPage';
import {
  AthletesDuelPanel,
  SeasonLeaderboardTable,
  buildDuelComparison,
  type LeaderboardEntryData,
} from '../../../src/web/pages/AthletesPage';

type RunSplitRow = components['schemas']['RunSplitRow'];
type LegStatItem = components['schemas']['LegStatItem'];
type EventHistory = components['schemas']['EventHistoryResponse'];
type AthleteBadge = components['schemas']['AthleteBadge'];

function makeSplitRow(
  overrides: Partial<RunSplitRow> & Pick<RunSplitRow, 'run_id' | 'bib' | 'player_name' | 'legs'>,
): RunSplitRow {
  return {
    entry_mode: 'LIGHTWEIGHT',
    ...overrides,
  };
}

function makeLegStat(
  legIndex: number,
  overrides: Partial<LegStatItem> = {},
): LegStatItem {
  return {
    leg_index: legIndex,
    from_seq: legIndex - 1,
    to_seq: legIndex,
    sample_count: 3,
    avg_duration_ms: 12000,
    min_duration_ms: 10000,
    max_duration_ms: 16000,
    avg_pace_sec_per_km: 120,
    distance_m: 100,
    ...overrides,
  };
}

function makeRecord(
  overrides: Partial<AthleteRunSummary> & Pick<AthleteRunSummary, 'id' | 'kind' | 'event_id'>,
): AthleteRunSummary {
  return {
    event_name: '测试赛',
    outcome: 'VALID',
    timestamp: 0,
    ...overrides,
  } as unknown as AthleteRunSummary;
}

function makeLeaderboardEntry(
  overrides: Partial<LeaderboardEntryData> &
    Pick<LeaderboardEntryData, 'athlete_id' | 'member_code' | 'name'>,
): LeaderboardEntryData {
  return {
    rank: 1,
    group_name: 'A组',
    is_active: true,
    score: 0,
    valid_race_count: 0,
    training_count: 0,
    total_distance_m: 0,
    avg_pace_sec_per_km: null,
    top3_count: 0,
    zero_mistake_streak: 0,
    fastest_leg_count: 0,
    badges: [],
    style_code: 'ROOKIE',
    style_label: '待启航',
    style_description: '描述',
    ...overrides,
  };
}

function makeSegments(
  ownerId: number,
  startWallMs: number,
  startElapsedMs: number,
  durationMs: number,
): TrackSegments {
  return {
    owner_type: 'RACE',
    owner_id: ownerId,
    athlete_id: null,
    player_name: `选手${ownerId}`,
    entry_mode: 'LIGHTWEIGHT',
    group_name_snapshot: null,
    expected_track_segments: ['dev:boot-1:0'],
    total_point_count: 2,
    total_distance_m: 20,
    segments: [
      {
        segment_key: 'dev:boot-1:0',
        segment_seq: 0,
        start_boot_id: 'boot-1',
        start_elapsed_ms: startElapsedMs,
        point_count: 2,
        total_distance_m: 20,
        break_before: false,
        break_reason: null,
        points: [
          {
            lng_wgs84: 116.39,
            lat_wgs84: 39.9,
            elapsed_ms: 0,
            captured_at_device: startWallMs,
          },
          {
            lng_wgs84: 116.4,
            lat_wgs84: 39.91,
            elapsed_ms: durationMs,
            captured_at_device: startWallMs + durationMs,
          },
        ],
      },
    ],
  } as unknown as TrackSegments;
}

const BADGES: AthleteBadge[] = [
  { code: 'CHAMPION', label: '冠军猎手', description: '至少 1 次正式赛夺冠。' },
  { code: 'PODIUM', label: '领奖台常客', description: '累计 3 次及以上进入正式赛前三。' },
];

describe('W3 history split matrix, CSV and pace card', () => {
  const splits: RunSplitRow[] = [
    makeSplitRow({
      run_id: 1,
      bib: '001',
      player_name: '甲',
      rank: 1,
      effective_duration_ms: 22000,
      legs: [
        { leg_index: 1, from_seq: 0, to_seq: 1, duration_ms: 10000 },
        { leg_index: 2, from_seq: 1, to_seq: 2, duration_ms: 11000 },
      ],
    }),
    makeSplitRow({
      run_id: 2,
      bib: '002',
      player_name: '乙',
      rank: 2,
      effective_duration_ms: 30000,
      legs: [
        { leg_index: 1, from_seq: 0, to_seq: 1, duration_ms: 14000 },
        { leg_index: 2, from_seq: 1, to_seq: 2, duration_ms: 30000 },
      ],
    }),
  ];
  const stats: LegStatItem[] = [
    makeLegStat(1, { sample_count: 3, avg_duration_ms: 12000, min_duration_ms: 10000 }),
    makeLegStat(2, { sample_count: 2, avg_duration_ms: 18000, min_duration_ms: 15000 }),
  ];

  it('flags mistakes only when the leg sample count is at least 3', () => {
    const matrix = buildSplitMatrix(splits, stats);
    expect(matrix.columns.map((column) => column.legIndex)).toEqual([1, 2]);
    const rowA = matrix.rows.find((row) => row.runId === 1);
    const rowB = matrix.rows.find((row) => row.runId === 2);
    expect(rowA?.cells[0]).toMatchObject({ isFastest: true, isMistake: false });
    expect(rowB?.cells[0]).toMatchObject({ isFastest: false, isMistake: true });
    // Leg 2 has sample_count 2, so slow splits must not be marked red.
    expect(rowB?.cells[1]).toMatchObject({ isMistake: false });

    const markup = renderToStaticMarkup(
      <SplitMatrixTable splits={splits} legStats={stats} controlCount={2} />,
    );
    expect(markup).toContain('data-mistake="true"');
    expect(markup).toContain('样本 3');
    expect(markup).toContain('样本 2（不标红）');
  });

  it('builds a mistake radar against fastest leg references', () => {
    const radar = buildMistakeRadar(splits, stats, 2);
    expect(radar?.runId).toBe(2);
    expect(radar?.axes[0]).toMatchObject({ legIndex: 1, lossMs: 4000, hasMistake: true });
    expect(radar?.axes[1]).toMatchObject({ legIndex: 2, lossMs: 15000, hasMistake: false });
    const markup = renderToStaticMarkup(<MistakeRadar splits={splits} legStats={stats} />);
    expect(markup).toContain('data-testid="mistake-radar"');
    expect(markup).toContain('当前选手：<strong class="text-tactical-ink">甲</strong>');
    const slowerMarkup = renderToStaticMarkup(
      <MistakeRadar splits={[splits[1]]} legStats={stats} />,
    );
    expect(slowerMarkup).toContain('第 1 段 +');
    expect(slowerMarkup).toContain(':04.0');
  });

  it('exports split CSV with BOM, escaping and formula neutralization', () => {
    const trickySplits: RunSplitRow[] = [
      makeSplitRow({
        run_id: 7,
        bib: '=1+1',
        player_name: '王"五",测试',
        rank: null,
        legs: [{ leg_index: 1, from_seq: 0, to_seq: 1, duration_ms: 9000 }],
      }),
    ];
    const csv = buildSplitsCsv(trickySplits);
    expect(csv.startsWith('\uFEFFrun_id,bib,player_name,rank,leg_index,from_seq,to_seq,duration_ms')).toBe(true);
    expect(csv).toContain("7,'=1+1,\"王\"\"五\"\",测试\",,1,0,1,9000");
    expect(buildSplitsCsv([])).toBe('');
  });

  it('renders a printable pace card with route totals and leg targets', () => {
    const history = {
      event_id: 1,
      name: '秋季测试赛',
      status: 'ENDED',
      control_count: 2,
      total_distance_m: 1000,
      registered_count: 10,
      registration_cancelled_count: 0,
      occupied_count: 0,
      finished_count: 10,
      valid_count: 8,
      leaderboard: [],
      runs: [],
      control_stats: [],
      leg_stats: stats,
      per_run_splits: splits,
    } as unknown as EventHistory;
    const markup = renderToStaticMarkup(<PaceCard history={history} legStats={stats} />);
    expect(markup).toContain('分段配速参考卡（Pace Card）');
    expect(markup).toContain('打印 Pace Card');
    expect(markup).toContain('秋季测试赛');
    expect(markup).toContain('起点 → 第 1 点');
    expect(markup).toContain('0:13.2');
  });
});

describe('W3 analysis time query, ghost replay and GPX', () => {
  it('maps public time selection to inclusive backend UTC ms bounds', () => {
    expect(toAnalysisTimeQuery({ preset: 'ALL', basis: 'started', customStart: '', customEnd: '' })).toEqual({
      startAt: undefined,
      endAt: undefined,
      inverted: false,
    });
    const query = toAnalysisTimeQuery({
      preset: 'CUSTOM',
      basis: 'started',
      customStart: '2026-01-01',
      customEnd: '2026-01-02',
    });
    expect(query.startAt).toBe(Date.UTC(2025, 11, 31, 16, 0, 0));
    // End date is inclusive in UI, exclusive boundary is reduced by 1 ms for the API.
    expect(query.endAt).toBe(Date.UTC(2026, 0, 2, 16, 0, 0) - 1);
    expect(
      toAnalysisTimeQuery({
        preset: 'CUSTOM',
        basis: 'started',
        customStart: '2026-01-03',
        customEnd: '2026-01-01',
      }),
    ).toEqual({ startAt: undefined, endAt: undefined, inverted: true });
  });

  it('aligns 2–4 ghost tracks in relative and real-time modes', () => {
    const baseWall = 1_700_000_000_000;
    const sources: GhostTrackSource[] = [
      {
        key: 'RACE:1',
        label: '甲',
        ownerType: 'RACE',
        ownerId: 1,
        segments: makeSegments(1, baseWall, 0, 10000),
      },
      {
        key: 'RACE:2',
        label: '乙',
        ownerType: 'RACE',
        ownerId: 2,
        segments: makeSegments(2, baseWall + 5000, 0, 10000),
      },
    ];
    const relative = buildGhostReplay(sources, 'relative');
    expect(relative.tracks).toHaveLength(2);
    expect(relative.durationMs).toBe(10000);
    expect(relative.tracks.every((track) => track.startOffsetMs === 0)).toBe(true);
    const relativeFrame = ghostFrameAt(relative, 2000);
    expect(relativeFrame.entries.every((entry) => entry.frame !== null)).toBe(true);

    const realTime = buildGhostReplay(sources, 'realTime');
    expect(realTime.tracks.map((track) => track.startOffsetMs)).toEqual([0, 5000]);
    expect(realTime.durationMs).toBe(15000);
    const beforeSecondStarts = ghostFrameAt(realTime, 2000);
    expect(beforeSecondStarts.entries[0].frame).not.toBeNull();
    expect(beforeSecondStarts.entries[1].frame).toBeNull();
    const bothRunning = ghostFrameAt(realTime, 7000);
    expect(bothRunning.entries[0].frame?.lngWgs84).toBeCloseTo(116.397);
    expect(bothRunning.entries[1].frame?.lngWgs84).toBeCloseTo(116.392);
    expect(bothRunning.entries.every((entry) => entry.frame !== null)).toBe(true);

    const capped = buildGhostReplay(
      Array.from({ length: 5 }, (_, index) => ({
        key: `RACE:${index + 1}`,
        label: `P${index + 1}`,
        ownerType: 'RACE' as const,
        ownerId: index + 1,
        segments: makeSegments(index + 1, baseWall, 0, 5000),
      })),
    );
    expect(capped.tracks).toHaveLength(GHOST_MAX_RUNNERS);
  });

  it('builds GPX 1.1 with escaped names, times and per-segment trkseg', () => {
    const segments = makeSegments(1, 1_700_000_000_000, 0, 5000);
    const xml = buildGpx(
      [
        { name: '甲 & <测试>', segments: segments.segments },
        { name: '乙', segments: segments.segments },
      ],
      { name: '赛事 "A"', generatedAtMs: 1_700_000_010_000 },
    );
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain('version="1.1"');
    expect(xml).toContain('xmlns="http://www.topografix.com/GPX/1/1"');
    expect(xml).toContain('<name>甲 &amp; &lt;测试&gt;</name>');
    expect(xml).toContain('<name>赛事 &quot;A&quot;</name>');
    expect(xml.match(/<trk>/g)).toHaveLength(2);
    expect(xml.match(/<trkseg>/g)).toHaveLength(2);
    expect(xml).toContain('<trkpt lat="39.9000000" lon="116.3900000">');
    expect(xml).toContain('<time>2023-11-14T22:13:25.000Z</time>');
  });
});

describe('W3 athlete calendar, honors and leaderboard duel', () => {
  const items: AthleteRunSummary[] = [
    makeRecord({
      id: 1,
      kind: 'RACE',
      event_id: 11,
      finished_at_device: Date.UTC(2026, 0, 1, 15), // 2026-01-01 23:00 Shanghai
    }),
    makeRecord({
      id: 2,
      kind: 'TRAINING',
      event_id: 11,
      finished_at_device: Date.UTC(2026, 0, 1, 16), // 2026-01-02 00:00 Shanghai
    }),
    makeRecord({
      id: 3,
      kind: 'RACE',
      event_id: 12,
      finished_at_device: Date.UTC(2026, 0, 2, 4), // 2026-01-02 12:00 Shanghai
    }),
  ];

  it('aggregates activity calendar in Asia/Shanghai natural days', () => {
    expect(shanghaiDateKey(Date.UTC(2026, 0, 1, 15))).toBe('2026-01-01');
    expect(shanghaiDateKey(Date.UTC(2026, 0, 1, 16))).toBe('2026-01-02');
    expect(buildActivityCalendarYearOptions(items)).toEqual([2026]);
    const calendar = buildActivityCalendar(items, 2026);
    expect(calendar.totalCount).toBe(3);
    expect(calendar.activeDays).toBe(2);
    expect(calendar.maxCount).toBe(2);
    expect(calendar.weeks.every((week) => week.days.length === 7)).toBe(true);
    // 2026-01-01 is Thursday, so the first week pads Monday–Wednesday with null.
    expect(calendar.weeks[0].days.slice(0, 3)).toEqual([null, null, null]);
    expect(calendar.weeks[0].days[3]).toMatchObject({
      date: '2026-01-01',
      count: 1,
      raceCount: 1,
      intensity: 2,
    });
    expect(calendar.weeks[0].days[4]).toMatchObject({
      date: '2026-01-02',
      count: 2,
      raceCount: 1,
      trainingCount: 1,
      intensity: 4,
    });
    const markup = renderToStaticMarkup(
      <ActivityHeatCalendar
        items={items}
        year={2026}
        years={[2026]}
        selectedDate="2026-01-02"
        onYearChange={() => undefined}
        onSelectDate={() => undefined}
      />,
    );
    expect(markup).toContain('data-testid="heat-day-2026-01-02"');
    expect(markup).toContain('data-count="2"');
    expect(markup).toContain('aria-pressed="true"');
  });

  it('renders honor badges and style profile with the 3-race gate message', () => {
    const entry = makeLeaderboardEntry({
      athlete_id: 1,
      member_code: 'A001',
      name: '甲',
      score: 40,
      valid_race_count: 4,
      training_count: 2,
      top3_count: 4,
      zero_mistake_streak: 3,
      fastest_leg_count: 9,
      badges: BADGES,
      style_code: 'SPEEDSTER',
      style_label: '速度爆发型',
      style_description: '多次进入前三并频繁跑出赛段最快分段。',
    });
    const markup = renderToStaticMarkup(<AthleteHonorPanel entry={entry} />);
    expect(markup).toContain('速度爆发型');
    expect(markup).toContain('冠军猎手');
    expect(markup).toContain('data-badge-code="PODIUM"');
    expect(markup).toContain('有效正式赛 4 场');

    const gated = renderToStaticMarkup(
      <AthleteHonorPanel
        entry={makeLeaderboardEntry({
          athlete_id: 2,
          member_code: 'B001',
          name: '乙',
          valid_race_count: 2,
        })}
      />,
    );
    expect(gated).toContain('有效正式赛不足 3 场（当前 2 场）');
    expect(renderToStaticMarkup(<AthleteHonorPanel entry={null} loading />)).toContain(
      '正在加载荣誉勋章与战术风格画像',
    );
  });

  it('compares two athletes across duel dimensions and renders the leaderboard', () => {
    const left = makeLeaderboardEntry({
      athlete_id: 1,
      member_code: 'A001',
      name: '甲',
      rank: 1,
      score: 40,
      valid_race_count: 4,
      avg_pace_sec_per_km: 300,
      top3_count: 4,
      zero_mistake_streak: 3,
      fastest_leg_count: 6,
      training_count: 3,
      total_distance_m: 4000,
      badges: BADGES,
      style_code: 'SPEEDSTER',
      style_label: '速度爆发型',
      style_description: '多次进入前三并频繁跑出赛段最快分段。',
    });
    const right = makeLeaderboardEntry({
      athlete_id: 2,
      member_code: 'B001',
      name: '乙',
      rank: 2,
      score: 20,
      valid_race_count: 3,
      avg_pace_sec_per_km: 320,
      top3_count: 1,
      zero_mistake_streak: 1,
      fastest_leg_count: 2,
      training_count: 4,
      total_distance_m: 3000,
    });
    const duel = buildDuelComparison(left, right);
    const pace = duel.metrics.find((metric) => metric.key === 'avg_pace_sec_per_km');
    expect(pace?.leftBetter).toBe(true);
    expect(pace?.higherIsBetter).toBe(false);
    const training = duel.metrics.find((metric) => metric.key === 'training_count');
    expect(training?.rightBetter).toBe(true);
    expect(duel.leftWins).toBe(7);
    expect(duel.rightWins).toBe(1);
    expect(duel.ties).toBe(0);

    const duelMarkup = renderToStaticMarkup(<AthletesDuelPanel entries={[left, right]} />);
    expect(duelMarkup).toContain('data-testid="athlete-duel-panel"');
    expect(duelMarkup).toContain('data-testid="duel-metric-avg_pace_sec_per_km"');
    expect(duelMarkup).toContain('配速越低越好'.replace('越低', '（越低'));
    expect(duelMarkup).toContain('甲');
    expect(duelMarkup).toContain('乙');

    const tableMarkup = renderToStaticMarkup(
      <MemoryRouter>
        <SeasonLeaderboardTable
          entries={[
            left,
            makeLeaderboardEntry({
              athlete_id: 3,
              member_code: 'C001',
              name: '丙',
              valid_race_count: 1,
            }),
          ]}
        />
      </MemoryRouter>,
    );
    expect(tableMarkup).toContain('data-testid="season-leaderboard"');
    expect(tableMarkup).toContain('冠军猎手');
    expect(tableMarkup).toContain('速度爆发型');
    expect(tableMarkup).toContain('有效正式赛 &lt; 3');
  });
});
