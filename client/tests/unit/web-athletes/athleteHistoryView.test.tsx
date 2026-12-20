import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AthleteHistoryPage, AthleteRecordRow, TrendSparkline } from '../../../src/web/pages/AthleteHistoryPage';
import {
  buildTrendPoints,
  classifyAthleteRecord,
  computePaceSecPerKm,
  effectiveDurationMs,
  filterAthleteRecords,
  isClockHiddenRecord,
  recordTimestamp,
  summarizeAthleteRecords,
  type AthleteTrendPoint,
} from '../../../src/web/pages/athleteHistoryView';
import type { AthleteRunSummary } from '../../../src/web/pages/adminApi';

const TOKEN_KEY = 'orienteering.admin.token.v1';

function stubBrowser(): void {
  const data = new Map<string, string>([[TOKEN_KEY, 'test-token']]);
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    location: { origin: 'http://192.0.2.10:15533', hostname: '192.0.2.10' },
    localStorage: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, String(value));
      },
      removeItem: (key: string) => {
        data.delete(key);
      },
    },
  }));
}

function makeSummary(
  overrides: Partial<AthleteRunSummary> & Pick<AthleteRunSummary, 'kind' | 'id'>,
): AthleteRunSummary {
  return {
    event_id: 9,
    event_name: '校园定向赛',
    event_status: 'ENDED',
    rule_version: 'LEGACY',
    entry_mode: 'MEMBER',
    group_name_snapshot: 'A组',
    outcome: null,
    phase: null,
    finish_type: null,
    training_status: null,
    duration_ms: null,
    effective_duration_ms: null,
    track_status: 'NONE',
    provisional: false,
    expired: false,
    ...overrides,
  };
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  stubBrowser();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('athlete record classification', () => {
  it('classifies formal race outcomes and provisional flags', () => {
    const valid = classifyAthleteRecord(
      makeSummary({
        kind: 'RACE',
        id: 1,
        outcome: 'VALID',
        phase: 'CLOSED',
        duration_ms: 600_000,
        effective_duration_ms: 600_000,
      }),
    );
    expect(valid).toMatchObject({ key: 'VALID', label: '有效', tone: 'success', provisional: false });

    const provisional = classifyAthleteRecord(
      makeSummary({
        kind: 'RACE',
        id: 2,
        event_status: 'PUBLISHED',
        outcome: 'VALID',
        phase: 'CLOSED',
        duration_ms: 600_000,
        provisional: true,
      }),
    );
    expect(provisional).toMatchObject({ key: 'VALID', label: '有效', provisional: true });

    expect(
      classifyAthleteRecord(
        makeSummary({ kind: 'RACE', id: 3, outcome: 'INCOMPLETE_UPLOAD', phase: 'CLOSED' }),
      ),
    ).toMatchObject({ key: 'INCOMPLETE_UPLOAD', label: '缺件', tone: 'warning' });
    expect(
      classifyAthleteRecord(makeSummary({ kind: 'RACE', id: 4, phase: 'RUNNING' })),
    ).toMatchObject({ key: 'PENDING', label: '未出分', tone: 'neutral' });
  });

  it('marks a valid race with both durations cleared as clock hidden', () => {
    const hidden = makeSummary({ kind: 'RACE', id: 5, outcome: 'VALID', phase: 'CLOSED' });
    expect(isClockHiddenRecord(hidden)).toBe(true);
    expect(classifyAthleteRecord(hidden)).toMatchObject({
      key: 'VALID',
      label: '有效',
      clockHidden: true,
    });
    expect(
      isClockHiddenRecord(
        makeSummary({
          kind: 'RACE',
          id: 6,
          outcome: 'VALID',
          duration_ms: 500_000,
          effective_duration_ms: 500_000,
        }),
      ),
    ).toBe(false);
    expect(
      isClockHiddenRecord(makeSummary({ kind: 'TRAINING', id: 7, outcome: 'VALID' })),
    ).toBe(false);
  });

  it('classifies training runs including expired and audit-only states', () => {
    expect(
      classifyAthleteRecord(
        makeSummary({
          kind: 'TRAINING',
          id: 11,
          training_status: 'IN_PROGRESS',
          expired: true,
        }),
      ),
    ).toMatchObject({ key: 'EXPIRED', label: '已过期', tone: 'warning', expired: true });
    expect(
      classifyAthleteRecord(
        makeSummary({ kind: 'TRAINING', id: 12, training_status: 'IN_PROGRESS' }),
      ),
    ).toMatchObject({ key: 'IN_PROGRESS', label: '进行中' });
    expect(
      classifyAthleteRecord(
        makeSummary({ kind: 'TRAINING', id: 13, training_status: 'SUBMITTED', outcome: 'VALID' }),
      ),
    ).toMatchObject({ key: 'VALID', label: '有效', tone: 'success' });
    expect(
      classifyAthleteRecord(
        makeSummary({ kind: 'TRAINING', id: 14, training_status: 'SUBMITTED', outcome: 'INVALID' }),
      ),
    ).toMatchObject({ key: 'INVALID', label: '无效', tone: 'danger' });
    expect(
      classifyAthleteRecord(
        makeSummary({ kind: 'TRAINING', id: 15, training_status: 'ABANDONED' }),
      ),
    ).toMatchObject({ key: 'ABANDONED', label: '弃权', tone: 'warning' });
  });

  it('filters records by formal race or post-event training', () => {
    const race = makeSummary({ kind: 'RACE', id: 1, outcome: 'VALID', effective_duration_ms: 600_000 });
    const training = makeSummary({
      kind: 'TRAINING',
      id: 2,
      training_status: 'SUBMITTED',
      outcome: 'VALID',
      effective_duration_ms: 450_000,
    });
    expect(filterAthleteRecords([race, training], 'ALL')).toHaveLength(2);
    expect(filterAthleteRecords([race, training], 'RACE')).toEqual([race]);
    expect(filterAthleteRecords([race, training], 'TRAINING')).toEqual([training]);
  });
});

describe('athlete trend calculations', () => {
  it('computes pace in seconds per kilometre and rejects unusable inputs', () => {
    expect(computePaceSecPerKm(600_000, 2_000)).toBe(300);
    expect(computePaceSecPerKm(90_000, 1_500)).toBe(60);
    expect(computePaceSecPerKm(600_000, null)).toBeNull();
    expect(computePaceSecPerKm(null, 1_000)).toBeNull();
    expect(computePaceSecPerKm(0, 1_000)).toBeNull();
    expect(computePaceSecPerKm(Number.NaN, 1_000)).toBeNull();
  });

  it('prefers effective duration and falls back through available timestamps', () => {
    expect(effectiveDurationMs(makeSummary({ kind: 'RACE', id: 1, duration_ms: 700, effective_duration_ms: 600 }))).toBe(600);
    expect(effectiveDurationMs(makeSummary({ kind: 'RACE', id: 2, duration_ms: 700 }))).toBe(700);
    expect(effectiveDurationMs(makeSummary({ kind: 'RACE', id: 3, duration_ms: 0 }))).toBeNull();
    expect(
      recordTimestamp(
        makeSummary({
          kind: 'RACE',
          id: 1,
          prepared_at: 100,
          started_at_device: 200,
          finished_at_device: 300,
          result_ready_at: 400,
        }),
      ),
    ).toBe(400);
    expect(
      recordTimestamp(makeSummary({ kind: 'TRAINING', id: 2, prepared_at: 100, started_at_device: 200 })),
    ).toBe(200);
    expect(recordTimestamp(makeSummary({ kind: 'TRAINING', id: 3 }))).toBe(0);
  });

  it('builds chronological trend points, skipping hidden or unfinished records', () => {
    const items = [
      makeSummary({
        kind: 'RACE',
        id: 1,
        event_id: 9,
        event_name: '第二场正式赛',
        outcome: 'VALID',
        duration_ms: 600_000,
        effective_duration_ms: 600_000,
        result_ready_at: 2_000,
      }),
      makeSummary({
        kind: 'TRAINING',
        id: 2,
        event_id: 9,
        event_name: '第二场训练',
        training_status: 'SUBMITTED',
        outcome: 'VALID',
        effective_duration_ms: 300_000,
        finished_at_device: 3_000,
      }),
      // 核时隐藏（双时长置空）不进入趋势
      makeSummary({ kind: 'RACE', id: 3, outcome: 'VALID', result_ready_at: 1_000 }),
      // 未出分（无用时）不进入趋势
      makeSummary({ kind: 'RACE', id: 4, phase: 'RUNNING', result_ready_at: 500 }),
    ];
    const points = buildTrendPoints(items, { 9: 2_000 });

    expect(points.map((point) => point.key)).toEqual(['RACE-1', 'TRAINING-2']);
    expect(points.map((point) => point.durationMs)).toEqual([600_000, 300_000]);
    expect(points.map((point) => point.paceSecPerKm)).toEqual([300, 150]);
    expect(points[0]).toMatchObject({ kind: 'RACE', label: '第二场正式赛', timestamp: 2_000 });
  });

  it('keeps pace null when the event distance is unavailable', () => {
    const points = buildTrendPoints(
      [
        makeSummary({
          kind: 'RACE',
          id: 1,
          event_id: 21,
          outcome: 'VALID',
          effective_duration_ms: 480_000,
          started_at_device: 1_000,
        }),
      ],
      { 21: null },
    );
    expect(points).toHaveLength(1);
    expect(points[0].paceSecPerKm).toBeNull();
  });

  it('summarizes race, training, valid, provisional, expired and hidden counts', () => {
    const items = [
      makeSummary({
        kind: 'RACE',
        id: 1,
        outcome: 'VALID',
        effective_duration_ms: 600_000,
        provisional: true,
      }),
      makeSummary({ kind: 'RACE', id: 2, outcome: 'VALID', phase: 'CLOSED' }),
      makeSummary({ kind: 'TRAINING', id: 3, training_status: 'SUBMITTED', outcome: 'VALID' }),
      makeSummary({ kind: 'TRAINING', id: 4, training_status: 'IN_PROGRESS', expired: true }),
    ];
    expect(summarizeAthleteRecords(items)).toEqual({
      total: 4,
      race: 2,
      training: 2,
      valid: 3,
      provisional: 1,
      expired: 1,
      clockHidden: 1,
    });
  });
});

describe('athlete history rendering', () => {
  it('renders race and training rows with mode badge, status badges and formatted trend values', () => {
    const raceHtml = renderToStaticMarkup(
      <MemoryRouter>
        <table>
          <tbody>
            <AthleteRecordRow
              athleteId={5}
              record={makeSummary({
                kind: 'RACE',
                id: 1,
                event_name: '校园定向正式赛',
                outcome: 'VALID',
                phase: 'CLOSED',
                bib: '007',
                rank: 2,
                provisional: true,
                effective_duration_ms: 600_000,
                duration_ms: 600_000,
                track_status: 'UPLOADED',
              })}
              historyGroup="A组"
              distanceM={2_000}
            />
          </tbody>
        </table>
      </MemoryRouter>,
    );
    expect(raceHtml).toContain('正式赛');
    expect(raceHtml).toContain('队员模式');
    expect(raceHtml).toContain('校园定向正式赛');
    expect(raceHtml).toContain('参赛号 007');
    expect(raceHtml).toContain('有效');
    expect(raceHtml).toContain('暂定');
    expect(raceHtml).toContain('已上传');
    expect(raceHtml).toContain('10:00.0');
    expect(raceHtml).toContain('5:00 /km');
    expect(raceHtml).toContain('>2</td>');

    const hiddenHtml = renderToStaticMarkup(
      <MemoryRouter>
        <table>
          <tbody>
            <AthleteRecordRow
              athleteId={5}
              record={makeSummary({ kind: 'RACE', id: 2, outcome: 'VALID', phase: 'CLOSED' })}
              historyGroup={null}
              distanceM={null}
            />
          </tbody>
        </table>
      </MemoryRouter>,
    );
    expect(hiddenHtml).toContain('核时隐藏');
    expect(hiddenHtml).toContain('—');

    const expiredHtml = renderToStaticMarkup(
      <MemoryRouter>
        <table>
          <tbody>
            <AthleteRecordRow
              athleteId={5}
              record={makeSummary({
                kind: 'TRAINING',
                id: 3,
                training_status: 'IN_PROGRESS',
                expired: true,
              })}
              historyGroup="A组"
              distanceM={null}
            />
          </tbody>
        </table>
      </MemoryRouter>,
    );
    expect(expiredHtml).toContain('赛后训练');
    expect(expiredHtml).toContain('已过期');
    expect(expiredHtml).toContain('未交卷/不计入有效统计');
  });

  it('renders trend sparklines with accessible labels and empty hints', () => {
    const points: AthleteTrendPoint[] = [
      {
        key: 'RACE-1',
        kind: 'RACE',
        label: '第一场',
        timestamp: 1_000,
        durationMs: 600_000,
        paceSecPerKm: 300,
        provisional: false,
        expired: false,
      },
      {
        key: 'RACE-2',
        kind: 'RACE',
        label: '第二场',
        timestamp: 2_000,
        durationMs: 540_000,
        paceSecPerKm: 270,
        provisional: true,
        expired: false,
      },
    ];
    const html = renderToStaticMarkup(
      <TrendSparkline
        title="用时趋势"
        seriesLabel="用时"
        points={points}
        valueOf={(point) => point.durationMs}
        formatValue={(value) => `${value}`}
        emptyText="暂无数据"
        color="var(--tactical-accent)"
      />,
    );
    expect(html).toContain('aria-label="用时趋势折线图，共 2 场"');
    expect(html).toContain('最新 540000');
    expect(html).toContain('第一场');
    expect(html).toContain('第二场');
    expect(html).toContain('<polyline');

    const emptyHtml = renderToStaticMarkup(
      <TrendSparkline
        title="配速趋势"
        seriesLabel="配速"
        points={points}
        valueOf={() => null}
        formatValue={(value) => `${value}`}
        emptyText="暂无可计算配速的记录"
        color="var(--tactical-accent-iof)"
      />,
    );
    expect(emptyHtml).toContain('配速趋势');
    expect(emptyHtml).toContain('暂无可计算配速的记录');
    expect(emptyHtml).not.toContain('<svg');
  });

  it('renders the athlete history shell at /athletes/:athleteId/history', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/athletes/3/history']}>
        <Routes>
          <Route path="/athletes/:athleteId/history" element={<AthleteHistoryPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(html).toContain('web-tactical');
    expect(html).toContain('队员战绩趋势');
    expect(html).toContain('返回队员列表');
    expect(html).toContain('href="/athletes"');
    expect(html).toMatch(/<a[^>]*aria-current="page"[^>]*href="\/athletes"/);
    expect(html).toContain('正在加载队员战绩...');
  });

  it('links race and training records to the athlete record detail page and falls back when ids are invalid', () => {
    const renderRow = (
      overrides: Partial<AthleteRunSummary> & Pick<AthleteRunSummary, 'kind' | 'id'>,
      athleteId = 9,
    ) =>
      renderToStaticMarkup(
        <MemoryRouter>
          <table>
            <tbody>
              <AthleteRecordRow
                athleteId={athleteId}
                record={makeSummary(overrides)}
                historyGroup="A组"
                distanceM={2000}
              />
            </tbody>
          </table>
        </MemoryRouter>,
      );

    const endedRaceHtml = renderRow({
      kind: 'RACE',
      id: 1,
      event_id: 12,
      event_status: 'ENDED',
      outcome: 'VALID',
      provisional: false,
      effective_duration_ms: 600_000,
    });
    expect(endedRaceHtml).toContain('href="/athletes/9/records/RACE/1"');

    const liveRaceHtml = renderRow({
      kind: 'RACE',
      id: 2,
      event_id: 13,
      event_status: 'PUBLISHED',
      outcome: 'VALID',
      provisional: true,
      effective_duration_ms: 600_000,
    });
    expect(liveRaceHtml).toContain('href="/athletes/9/records/RACE/2"');

    const trainingHtml = renderRow({
      kind: 'TRAINING',
      id: 3,
      event_id: 14,
      event_status: 'ENDED',
      training_status: 'SUBMITTED',
      outcome: 'VALID',
    });
    expect(trainingHtml).toContain('href="/athletes/9/records/TRAINING/3"');

    const invalidIdHtml = renderRow(
      {
        kind: 'RACE',
        id: 4,
        event_id: 12,
        event_status: 'ENDED',
        outcome: 'VALID',
      },
      0,
    );
    expect(invalidIdHtml).not.toContain('<a ');
    expect(invalidIdHtml).toContain('校园定向赛');
  });
});
