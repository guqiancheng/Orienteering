import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { RealtimeSummaryCard } from '../../../src/mobile/pages/admin/AdminMonitorPage';
import type { components } from '../../../src/shared/api/schema';

type TelemetrySummary = components['schemas']['TelemetrySummary'];

const EMPTY_SUMMARY: TelemetrySummary = {
  active_runners: 0,
  total_runners: 0,
  finished_runners: 0,
  finish_rate: 0,
  fastest_pace_sec_per_km: null,
  leader_bib: null,
  recent_10m_finishes: 0,
  pending_appeals_count: 0,
  pending_appeals: [],
  pending_clock_reviews_count: 0,
};

const POPULATED_SUMMARY: TelemetrySummary = {
  active_runners: 3,
  total_runners: 12,
  finished_runners: 6,
  verified_runners: 5,
  valid_runners: 4,
  finish_rate: 0.5,
  fastest_pace_sec_per_km: 292.5,
  leader_bib: 'A07',
  recent_10m_finishes: 4,
  pending_appeals_count: 2,
  pending_appeals: [
    { run_id: 1005, bib: 'A05', player_name: '刘洋' },
    { run_id: 1010, bib: 'A10', player_name: '郑一' },
  ],
  pending_clock_reviews_count: 1,
};

describe('App 监控页实时态势摘要', () => {
  it('3×2 指标卡展示在途/总人数、最快配速、冲线/核验/有效与待办提醒', () => {
    const html = renderToStaticMarkup(<RealtimeSummaryCard telemetry={POPULATED_SUMMARY} />);

    expect(html).toContain('实时态势');
    expect(html).toContain('在途 / 总人数');
    expect(html).toContain('3 / 12');
    expect(html).toContain('冲线率 50.0% · 冲线 6');
    expect(html).toContain('最快配速');
    expect(html).toContain('4:53');
    expect(html).toContain('领先 #A07');
    expect(html).toContain('近 10 分钟冲线');
    expect(html).toContain('累计冲线 6');
    expect(html).toContain('核验完成');
    expect(html).toContain('>5<');
    expect(html).toContain('成绩有效');
    expect(html).toContain('>4<');
    expect(html).toContain('待办申诉 / 核时');
    expect(html).toContain('2 / 1');
    expect(html).toContain('存在待处理申诉');
    expect(html).toContain('tabular-nums');
  });

  it('空态展示零值与占位，不出现 NaN', () => {
    const html = renderToStaticMarkup(<RealtimeSummaryCard telemetry={EMPTY_SUMMARY} />);

    expect(html).toContain('0 / 0');
    expect(html).toContain('—');
    expect(html).toContain('暂无有效成绩');
    expect(html).toContain('暂无待办');
    expect(html).not.toContain('NaN');
  });

  it('仅有待核时记录时提示待核时而非申诉', () => {
    const html = renderToStaticMarkup(
      <RealtimeSummaryCard
        telemetry={{
          ...EMPTY_SUMMARY,
          pending_clock_reviews_count: 2,
        }}
      />,
    );

    expect(html).toContain('0 / 2');
    expect(html).toContain('存在待核时记录');
  });
});
