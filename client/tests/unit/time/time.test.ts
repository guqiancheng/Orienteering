import { describe, expect, it } from 'vitest';
import {
  formatLeaderboardName,
  formatServerReportedTime,
  formatShanghaiHHMM,
  formatStartTimeLabel,
} from '../../../src/shared/time';

describe('Asia/Shanghai leaderboard time display', () => {
  it('formats device start time as HH:MM in Asia/Shanghai regardless of local timezone', () => {
    expect(formatShanghaiHHMM(Date.UTC(2026, 0, 1, 3, 45))).toBe('11:45');
    // 16:05 UTC is 00:05 the next day in Asia/Shanghai.
    expect(formatShanghaiHHMM(Date.UTC(2026, 0, 1, 16, 5))).toBe('00:05');
    expect(formatShanghaiHHMM(Date.UTC(2026, 11, 31, 23, 59))).toBe('07:59');
  });

  it('treats missing or invalid start timestamps as 开始时间未知', () => {
    expect(formatShanghaiHHMM(null)).toBeNull();
    expect(formatShanghaiHHMM(undefined)).toBeNull();
    expect(formatShanghaiHHMM(0)).toBeNull();
    expect(formatShanghaiHHMM(Number.NaN)).toBeNull();
    expect(formatStartTimeLabel(null)).toBe('开始时间未知');
    expect(formatStartTimeLabel(Date.UTC(2026, 0, 1, 3, 45))).toBe('11:45');
  });

  it('shows leaderboard rows as 姓名 (HH:MM) without changing player_name', () => {
    const entry = { player_name: '李明', started_at_device: Date.UTC(2026, 0, 1, 3, 45) };
    expect(formatLeaderboardName(entry)).toBe('李明 (11:45)');
    expect(entry.player_name).toBe('李明');
    expect(formatLeaderboardName({ player_name: '李明', started_at_device: null })).toBe(
      '李明 (开始时间未知)',
    );
  });

  it('labels server_started_at as 上报时间 instead of mixing it with departure time', () => {
    expect(formatServerReportedTime(Date.UTC(2026, 0, 1, 3, 45))).toBe('上报时间 11:45');
    expect(formatServerReportedTime(null)).toBe('上报时间未知');
  });
});
