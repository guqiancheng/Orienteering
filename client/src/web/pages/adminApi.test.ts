import { describe, expect, it } from 'vitest';

import { ApiClientError } from '../../shared/api';
import { describeApiError, isUnauthorized } from './adminApi';

describe('describeApiError', () => {
  it('shows the server code and message with a generic conflict hint', () => {
    const text = describeApiError(new ApiClientError(409, 'EVENT_NOT_DRAFT', '仅草稿赛事可出图。'));
    expect(text).toContain('仅草稿赛事可出图。');
    expect(text).toContain('EVENT_NOT_DRAFT');
    expect(text).toContain('刷新');
  });

  it('adds a generic hint for a temporarily unavailable service', () => {
    const text = describeApiError(new ApiClientError(503, 'BASEMAP_UNAVAILABLE', '底图服务不可用'));
    expect(text).toContain('BASEMAP_UNAVAILABLE');
    expect(text).toContain('稍后重试');
  });

  it('keeps every other status on the plain code and message', () => {
    expect(describeApiError(new ApiClientError(422, 'INVALID_CONTROL_CODE', '符号非法'))).toBe(
      '符号非法（INVALID_CONTROL_CODE）',
    );
  });

  it('falls back for non-API failures', () => {
    expect(describeApiError(new Error('网络中断'))).toBe('网络中断');
    expect(describeApiError('boom')).toBe('请求失败，请稍后重试。');
  });
});

describe('isUnauthorized', () => {
  it('matches only the 401 envelope', () => {
    expect(isUnauthorized(new ApiClientError(401, 'TOKEN_EXPIRED', 'expired'))).toBe(true);
    expect(isUnauthorized(new ApiClientError(409, 'CONFLICT', 'conflict'))).toBe(false);
    expect(isUnauthorized(new Error('401'))).toBe(false);
  });
});
