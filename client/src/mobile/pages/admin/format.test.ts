import { describe, expect, it } from 'vitest';
import {
  formatDurationMs,
  formatMsForInput,
  formatPaceSecPerKm,
  parseDurationSecondsToMs,
  shortenBootId,
} from './format';
import { adminPath, parseEventIdParam, parseEventRef, parseRunIdParam } from './paths';

describe('管理员界面格式化', () => {
  it('用时按十分之一秒展示，跨小时保留小时段', () => {
    expect(formatDurationMs(65_432)).toBe('01:05.4');
    expect(formatDurationMs(3_600_000)).toBe('1:00:00.0');
    expect(formatDurationMs(null)).toBe('—');
    expect(formatDurationMs(-1)).toBe('—');
  });

  it('配速按秒/公里展示为 m:ss，缺失或非法值显示占位', () => {
    expect(formatPaceSecPerKm(null)).toBe('—');
    expect(formatPaceSecPerKm(undefined)).toBe('—');
    expect(formatPaceSecPerKm(Number.NaN)).toBe('—');
    expect(formatPaceSecPerKm(-1)).toBe('—');
    expect(formatPaceSecPerKm(60)).toBe('1:00');
    expect(formatPaceSecPerKm(359.8)).toBe('6:00');
    expect(formatPaceSecPerKm(292.5)).toBe('4:53');
  });

  it('核时批准输入支持秒与 mm:ss.d，拒绝非正数与超精度', () => {
    expect(parseDurationSecondsToMs('125.3')).toBe(125_300);
    expect(parseDurationSecondsToMs('2:05.3')).toBe(125_300);
    expect(parseDurationSecondsToMs(' 90 ')).toBe(90_000);
    expect(parseDurationSecondsToMs('0')).toBeNull();
    expect(parseDurationSecondsToMs('-5')).toBeNull();
    expect(parseDurationSecondsToMs('1.2345')).toBeNull();
    expect(parseDurationSecondsToMs('abc')).toBeNull();
  });

  it('用时回填输入使用秒并保留 1 位小数', () => {
    expect(formatMsForInput(125_300)).toBe('125.3');
    expect(formatMsForInput(null)).toBe('');
    expect(formatMsForInput(0)).toBe('');
  });

  it('开机标识过长时截断，空值显示占位', () => {
    expect(shortenBootId('boot-demo-7f2a')).toBe('boot-demo-7f2a');
    expect(shortenBootId('boot-demo-very-long-id')).toBe('boot-demo-very-l…');
    expect(shortenBootId(null)).toBe('—');
  });
});

describe('管理员路由工具', () => {
  it('同时替换赛事与参赛记录参数', () => {
    expect(adminPath('/admin/events/:eventId/runs/:runId/review', { eventId: 7, runId: 42 })).toBe(
      '/admin/events/7/runs/42/review',
    );
    expect(adminPath('/admin/events/:eventId/monitor', { eventId: 7 })).toBe(
      '/admin/events/7/monitor',
    );
  });

  it('赛事与参赛记录 ID 只接受正整数', () => {
    expect(parseEventIdParam('12')).toBe(12);
    expect(parseEventIdParam('0')).toBeNull();
    expect(parseEventIdParam('-1')).toBeNull();
    expect(parseEventIdParam('abc')).toBeNull();
    expect(parseEventIdParam(undefined)).toBeNull();
    expect(parseRunIdParam('9')).toBe(9);
  });

  it('登录输入区分赛事码与赛事 ID', () => {
    expect(parseEventRef('A7C3K4')).toEqual({ kind: 'code', value: 'A7C3K4' });
    expect(parseEventRef('123')).toEqual({ kind: 'id', value: '123', eventId: 123 });
    expect(parseEventRef('123456')).toEqual({ kind: 'code', value: '123456' });
    expect(parseEventRef('12')).toEqual({ kind: 'id', value: '12', eventId: 12 });
    expect(parseEventRef('A7-C3')).toBeNull();
    expect(parseEventRef('')).toBeNull();
  });
});
