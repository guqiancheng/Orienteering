import { describe, expect, it } from 'vitest';

import { ApiClientError } from '../../shared/api';
import type { components } from '../../shared/api/schema';
import {
  applyArtifactMockOverlay,
  mockDownloadArtifact,
  mockPublishEvent,
  mockRenderArtifacts,
  mockUnpublishEvent,
  RENDERED_ARTIFACTS,
} from './artifactMock';

type EventDetail = components['schemas']['EventDetailResponse'];

let nextEventId = 900;

function makeEvent(overrides: Partial<EventDetail> = {}): EventDetail {
  nextEventId += 1;
  return {
    id: nextEventId,
    name: '校园短距离赛',
    status: 'DRAFT',
    gps_radius_m: 25,
    map_mode: 'ONLINE',
    course_revision: 3,
    state_version: 0,
    max_runners: 50,
    registered_count: 0,
    registration_cancelled_count: 0,
    occupied_count: 0,
    created_at: 1_700_000_000_000,
    checkpoints: [
      {
        id: 1,
        event_id: nextEventId,
        kind: 'START',
        seq: 0,
        lng_gcj02: 116.397,
        lat_gcj02: 39.909,
        code: null,
      },
      {
        id: 2,
        event_id: nextEventId,
        kind: 'CONTROL',
        seq: 1,
        lng_gcj02: 116.398,
        lat_gcj02: 39.91,
        code: 'A7',
      },
      {
        id: 3,
        event_id: nextEventId,
        kind: 'FINISH',
        seq: 2,
        lng_gcj02: 116.399,
        lat_gcj02: 39.911,
        code: null,
      },
    ],
    ...overrides,
  };
}

function expectApiError(fn: () => unknown, status: number, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ApiClientError);
    expect((error as ApiClientError).status).toBe(status);
    expect((error as ApiClientError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code} to be thrown`);
}

describe('mock artifact endpoints', () => {
  it('registers the five rendered files on the current course revision', () => {
    const event = makeEvent();
    const response = mockRenderArtifacts(event);

    expect(response.course_revision).toBe(3);
    expect(response.artifact_revision).toBe(3);
    expect(Object.keys(response.artifacts).sort()).toEqual([...RENDERED_ARTIFACTS].sort());
    expect(response.artifacts['map_player.png'].download_url).toBe(
      `/api/v1/admin/events/${event.id}/artifacts/map_player.png`,
    );
    expect(response.basemap_meta.bbox_gcj02).toEqual([116.397, 39.909, 116.399, 39.911]);

    const overlaid = applyArtifactMockOverlay(event);
    expect(overlaid.artifact_revision).toBe(3);
    expect(Object.keys(overlaid.artifacts ?? {})).toHaveLength(5);
  });

  it('refuses to render a published event or an empty course', () => {
    const published = makeEvent({ status: 'PUBLISHED' });
    expectApiError(() => mockRenderArtifacts(published), 409, 'EVENT_NOT_DRAFT');

    const empty = makeEvent({ checkpoints: [] });
    expectApiError(() => mockRenderArtifacts(empty), 409, 'COURSE_EMPTY');
  });

  it('publishes only a rendered revision and keeps retries idempotent', () => {
    const event = makeEvent();
    expectApiError(() => mockPublishEvent(event), 409, 'ARTIFACTS_OUTDATED');

    mockRenderArtifacts(event);
    const first = mockPublishEvent(event);
    expect(first.status).toBe('PUBLISHED');
    expect(first.join_code).toMatch(/^[ACDEFGHJKNPRTUVXY347]{6}$/);
    expect(first.artifact_revision).toBe(3);

    const retry = mockPublishEvent(event);
    expect(retry.join_code).toBe(first.join_code);
    expect(retry.published_at).toBe(first.published_at);

    const overlaid = applyArtifactMockOverlay(event);
    expect(overlaid.status).toBe('PUBLISHED');
    expect(overlaid.artifacts?.['join_qr.png']).toBeDefined();
  });

  it('blocks publishing after the course revision moved on', () => {
    const event = makeEvent();
    mockRenderArtifacts(event);
    const edited = { ...event, course_revision: 4 };
    expectApiError(() => mockPublishEvent(edited), 409, 'ARTIFACTS_OUTDATED');
  });

  it('reverts a published event only while nobody has joined', () => {
    const event = makeEvent();
    mockRenderArtifacts(event);
    mockPublishEvent(event);

    const joined = { ...event, registered_count: 2 };
    expectApiError(() => mockUnpublishEvent(joined), 409, 'EVENT_HAS_RUNNERS');

    expect(mockUnpublishEvent(event)).toEqual({ event_id: event.id, status: 'DRAFT' });
    expect(applyArtifactMockOverlay(event).status).toBe('DRAFT');
  });

  it('serves a labelled placeholder PDF whose xref offsets resolve', async () => {
    const event = makeEvent();
    mockRenderArtifacts(event);

    const { blob, filename } = await mockDownloadArtifact(event.id, 'cards.pdf');
    expect(filename).toBe('cards.pdf');
    expect(blob.type).toBe('application/pdf');

    const text = await blob.text();
    expect(text.startsWith('%PDF-1.4\n')).toBe(true);
    expect(text).toContain('MOCK PLACEHOLDER');
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);

    const xrefStart = Number(
      text
        .slice(text.lastIndexOf('startxref') + 'startxref'.length)
        .trim()
        .split('\n')[0],
    );
    expect(text.slice(xrefStart, xrefStart + 4)).toBe('xref');
    const entries = text
      .slice(xrefStart)
      .split('\n')
      .slice(3, 8)
      .map((line) => Number(line.slice(0, 10)));
    entries.forEach((offset, index) => {
      expect(text.slice(offset, offset + `${index + 1} 0 obj`.length)).toBe(`${index + 1} 0 obj`);
    });
  });

  it('rejects a download for an artifact that was never rendered', async () => {
    const event = makeEvent();
    await expect(mockDownloadArtifact(event.id, 'map_player.png')).rejects.toMatchObject({
      status: 404,
      code: 'ARTIFACT_NOT_FOUND',
    });
  });
});
