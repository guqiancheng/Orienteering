import fs from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AthleteHubPage from '../../../src/mobile/pages/AthleteHubPage';
import JoinPage from '../../../src/mobile/pages/JoinPage';
import ResultPage from '../../../src/mobile/pages/ResultPage';
import { PendingCleanupRetryScreen } from '../../../src/mobile/routes';

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('UI-MOBILE-POLISH-AND-MOTION', () => {
  it('uses --mobile-ink-muted and GPU transform keyframes in mobile-theme.css', () => {
    const cssPath = path.resolve(process.cwd(), 'src/mobile/pages/mobile-theme.css');
    const css = fs.readFileSync(cssPath, 'utf-8');
    expect(css).not.toContain('var(--mobile-muted)');
    expect(css).toContain('var(--mobile-ink-muted)');
    expect(css).toMatch(/@keyframes mobile-scan-sweep[\s\S]*transform:\s*translateY/);
    expect(css).not.toMatch(/@keyframes mobile-scan-sweep[\s\S]*top:/);
    expect(css).toMatch(/@keyframes mobile-hold-scan[\s\S]*transform:\s*translateX/);
    expect(css).not.toMatch(/@keyframes mobile-hold-scan[\s\S]*background-position/);
  });

  it('renders PendingCleanupRetryScreen with semantic mobile tokens instead of hardcoded slate classes', () => {
    const html = renderToStaticMarkup(
      <PendingCleanupRetryScreen onRetry={vi.fn()} error="err" />,
    );
    expect(html).toContain('bg-mobile-bg');
    expect(html).toContain('text-mobile-ink');
    expect(html).toContain('text-mobile-muted');
    expect(html).toContain('text-mobile-danger');
    expect(html).toContain('bg-mobile-primary');
    expect(html).toContain('text-mobile-on-primary');
    expect(html).not.toContain('text-slate-');
    expect(html).not.toContain('bg-slate-');
    expect(html).not.toContain('text-[#A22D25]');
  });

  it('mounts decorative aria-hidden canvases and --mobile-north accents on JoinPage, AthleteHubPage, and ResultPage', () => {
    const joinHtml = renderToStaticMarkup(
      <MemoryRouter>
        <JoinPage initialSession={null} initialAthleteSession={null} />
      </MemoryRouter>,
    );
    expect(joinHtml).toContain('data-testid="join-topo-canvas"');
    expect(joinHtml).toContain('aria-hidden="true"');
    expect(joinHtml).toContain('var(--mobile-north)');

    const hubHtml = renderToStaticMarkup(
      <MemoryRouter>
        <AthleteHubPage
          initialSession={{
            token: 'tok',
            serverInstanceId: 'srv-1',
            serverBaseUrl: 'http://localhost:8000',
            expiresAt: 9999999,
            savedAt: 1000,
            athlete: {
              id: 1,
              member_code: 'M001',
              name: '林知远',
              group_name: '男子甲组',
              is_active: true,
              created_at: 1000,
              updated_at: 1000,
            },
          }}
          initialCache={{ serverInstanceId: 'srv-1', athleteId: 1, items: [], syncedAt: 1000 }}
          initialActiveCredentials={null}
        />
      </MemoryRouter>,
    );
    expect(hubHtml).toContain('mobile-precheck-capsule');
    expect(hubHtml).toContain('data-testid="hub-compass-canvas"');
    expect(hubHtml).toContain('var(--mobile-north)');

    const resultHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ResultPage
          initialSession={{
            ruleVersion: 'RETAKE_V2',
            eventId: 1,
            eventName: '2026 春季校园定向',
            playerName: '林知远',
            bib: '018',
            runId: 10,
            runToken: 'rtok',
            n: 2,
            started: true,
            joinedAt: 1000,
          }}
          initialResult={{
            run_id: 10,
            event_id: 1,
            bib: '018',
            player_name: '林知远',
            phase: 'SUBMITTED',
            upload_state: 'READY',
            outcome: 'VALID',
            duration_ms: 1122600,
            approved_duration_ms: null,
            clock_anomaly: false,
            clock_review_state: 'NONE',
            appeal_state: 'NONE',
            appeal_reason: null,
            resolve_note: null,
            expected_count: 2,
            uploaded_count: 2,
            missing: [],
            controls: [],
          }}
        />
      </MemoryRouter>,
    );
    expect(resultHtml).toContain('mobile-poster-tilt');
    expect(resultHtml).toContain('data-testid="result-poster-canvas"');
    expect(resultHtml).toContain('var(--mobile-north)');
  });
});
