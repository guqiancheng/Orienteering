import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { PendingCleanupRetryScreen, resolvePlayerHomeTarget } from '../../../src/mobile/routes';
import { MOBILE_ROUTES } from '../../../src/mobile/paths';

describe('PlayerHomeRedirect slot coverage (G06)', () => {
  it('routes every active view slot to its exclusive page', () => {
    expect(resolvePlayerHomeTarget('race', false, false)).toBe(MOBILE_ROUTES.RACE);
    expect(resolvePlayerHomeTarget('confirm', false, false)).toBe(MOBILE_ROUTES.RACE);
    expect(resolvePlayerHomeTarget('upload', false, false)).toBe(MOBILE_ROUTES.UPLOAD);
    expect(resolvePlayerHomeTarget('result', false, false)).toBe(MOBILE_ROUTES.RESULT);
  });

  it('restores the lobby slot before falling back to hub or join', () => {
    expect(resolvePlayerHomeTarget('join', true, true)).toBe(MOBILE_ROUTES.LOBBY);
    expect(resolvePlayerHomeTarget('join', false, true)).toBe(MOBILE_ROUTES.LOBBY);
    expect(resolvePlayerHomeTarget('join', true, false)).toBe(MOBILE_ROUTES.HUB);
    expect(resolvePlayerHomeTarget('join', false, false)).toBe(MOBILE_ROUTES.JOIN);
  });

  it('restores an in-progress training slot after formal active views but before lobby/hub', () => {
    expect(
      resolvePlayerHomeTarget('join', true, false, MOBILE_ROUTES.TRAINING_RUN),
    ).toBe(MOBILE_ROUTES.TRAINING_RUN);
    expect(
      resolvePlayerHomeTarget('join', false, true, MOBILE_ROUTES.TRAINING_UPLOAD),
    ).toBe(MOBILE_ROUTES.TRAINING_UPLOAD);
    expect(
      resolvePlayerHomeTarget('join', true, false, MOBILE_ROUTES.TRAINING_RESULT),
    ).toBe(MOBILE_ROUTES.TRAINING_RESULT);
    expect(
      resolvePlayerHomeTarget('race', true, false, MOBILE_ROUTES.TRAINING_RUN),
    ).toBe(MOBILE_ROUTES.RACE);
    expect(
      resolvePlayerHomeTarget('upload', true, false, MOBILE_ROUTES.TRAINING_RUN),
    ).toBe(MOBILE_ROUTES.UPLOAD);
    expect(
      resolvePlayerHomeTarget('result', true, false, MOBILE_ROUTES.TRAINING_RUN),
    ).toBe(MOBILE_ROUTES.RESULT);
  });

  it('renders a fail-closed pending_cleanup retry screen', () => {
    const onRetry = vi.fn();
    const html = renderToStaticMarkup(
      <PendingCleanupRetryScreen onRetry={onRetry} error={new Error('disk full')} />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('本机参赛记录清理未完成');
    expect(html).toContain('重试清理');
    expect(html).toContain('data-cleanup-error="true"');
  });
});
