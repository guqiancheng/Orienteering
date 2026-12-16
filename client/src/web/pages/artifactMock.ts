/**
 * Opt-in stand-in for isolated artifact-flow development and tests.
 *
 * Production calls never select this module: `isArtifactMockEnabled()` requires
 * a development build and VITE_ENABLE_ARTIFACT_MOCK=1. State is memory-only,
 * overlays server details in that tab, and is not a substitute for backend
 * persistence or acceptance. Downloaded files are clearly labelled
 * placeholders, never real print artifacts.
 */

import { ApiClientError } from '../../shared/api';
import { CODE_DIGITS, CODE_LETTERS } from '../../shared/codes';
import type { components } from '../../shared/api/schema';

type ArtifactDescriptor = components['schemas']['ArtifactDescriptor'];
type ArtifactName = components['schemas']['ArtifactName'];
type BasemapMeta = components['schemas']['BasemapMeta'];
type EventDetail = components['schemas']['EventDetailResponse'];
type EventStatus = components['schemas']['EventStatus'];
type PublishEventResponse = components['schemas']['PublishEventResponse'];
type RenderArtifactsResponse = components['schemas']['RenderArtifactsResponse'];
type UnpublishEventResponse = components['schemas']['UnpublishEventResponse'];

/** The five files of the three-artifact set registered by a render. */
export const RENDERED_ARTIFACTS: readonly ArtifactName[] = [
  'map_player.png',
  'map_player.pdf',
  'map_staff.png',
  'map_staff.pdf',
  'cards.pdf',
];

const JOIN_QR: ArtifactName = 'join_qr.png';
const JOIN_CODE_ALPHABET = `${CODE_LETTERS}${CODE_DIGITS}`;
const MOCK_DPI = 300;
const MOCK_ZOOM = 17;
const MOCK_SCALE = 2;

interface MockArtifactState {
  status: EventStatus;
  joinCode: string | null;
  publishedAt: number | null;
  artifactRevision: number | null;
  artifacts: Record<string, ArtifactDescriptor>;
}

const states = new Map<number, MockArtifactState>();

function ensureState(event: EventDetail): MockArtifactState {
  const existing = states.get(event.id);
  if (existing) return existing;
  const created: MockArtifactState = {
    status: event.status,
    joinCode: event.join_code ?? null,
    publishedAt: event.published_at ?? null,
    artifactRevision: event.artifact_revision ?? null,
    artifacts: { ...(event.artifacts ?? {}) },
  };
  states.set(event.id, created);
  return created;
}

function controlCount(event: EventDetail): number {
  return (event.checkpoints ?? []).filter((checkpoint) => checkpoint.kind === 'CONTROL').length;
}

function descriptor(eventId: number, name: ArtifactName, revision: number): ArtifactDescriptor {
  return {
    name,
    download_url: `/api/v1/admin/events/${eventId}/artifacts/${name}`,
    status: 'READY',
    revision,
    sha256: null,
    size_bytes: null,
  };
}

function mockBasemapMeta(event: EventDetail): BasemapMeta {
  const points = (event.checkpoints ?? []).flatMap((checkpoint) =>
    checkpoint.lng_gcj02 == null || checkpoint.lat_gcj02 == null
      ? []
      : [{ lng: checkpoint.lng_gcj02, lat: checkpoint.lat_gcj02 }],
  );
  const lngs = points.map((point) => point.lng);
  const lats = points.map((point) => point.lat);
  const minLng = lngs.length > 0 ? Math.min(...lngs) : 0;
  const maxLng = lngs.length > 0 ? Math.max(...lngs) : 0;
  const minLat = lats.length > 0 ? Math.min(...lats) : 0;
  const maxLat = lats.length > 0 ? Math.max(...lats) : 0;
  const centerLng = (minLng + maxLng) / 2;
  const centerLat = (minLat + maxLat) / 2;
  const wmZoom = Math.min(MOCK_ZOOM + MOCK_SCALE, 18);
  const metersPerPx = (156543.03392 * Math.cos((centerLat * Math.PI) / 180)) / 2 ** wmZoom;
  return {
    zoom: MOCK_ZOOM,
    scale: MOCK_SCALE,
    wm_zoom: wmZoom,
    center_lng_gcj02: centerLng,
    center_lat_gcj02: centerLat,
    width_px: 1024,
    height_px: 1024,
    meters_per_px: metersPerPx,
    bbox_gcj02: [minLng, minLat, maxLng, maxLat],
    dpi: MOCK_DPI,
    scale_denominator: Math.round((metersPerPx * MOCK_DPI) / 0.0254),
  };
}

function generateJoinCode(): string {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => JOIN_CODE_ALPHABET[byte % JOIN_CODE_ALPHABET.length]).join('');
}

function publicBaseUrl(): string {
  return typeof window === 'undefined' ? '' : window.location.origin;
}

function publishResponse(event: EventDetail, state: MockArtifactState): PublishEventResponse {
  const joinCode = state.joinCode ?? '';
  return {
    event_id: event.id,
    status: 'PUBLISHED',
    join_code: joinCode,
    join_url: `${publicBaseUrl()}/join?code=${joinCode}`,
    join_qr_url: `/api/v1/admin/events/${event.id}/artifacts/${JOIN_QR}`,
    published_at: state.publishedAt ?? Date.now(),
    artifact_revision: event.course_revision,
  };
}

/** Re-applies the locally simulated artifact state on top of a fresh server detail. */
export function applyArtifactMockOverlay(event: EventDetail): EventDetail {
  const state = states.get(event.id);
  if (!state) return event;
  return {
    ...event,
    status: state.status,
    join_code: state.joinCode,
    published_at: state.publishedAt,
    artifact_revision: state.artifactRevision,
    artifacts: { ...state.artifacts },
  };
}

export function mockRenderArtifacts(event: EventDetail): RenderArtifactsResponse {
  const state = ensureState(event);
  if (state.status === 'ENDED') {
    throw new ApiClientError(410, 'EVENT_ENDED', '赛事已结束，无法再出图。');
  }
  if (state.status !== 'DRAFT') {
    throw new ApiClientError(409, 'EVENT_NOT_DRAFT', '仅草稿赛事可出图。');
  }
  if (controlCount(event) < 1) {
    throw new ApiClientError(409, 'COURSE_EMPTY', '请先在路线编辑器保存至少一个打卡点。');
  }

  const revision = event.course_revision;
  const artifacts: Record<string, ArtifactDescriptor> = {};
  for (const name of RENDERED_ARTIFACTS) {
    artifacts[name] = descriptor(event.id, name, revision);
  }
  state.artifacts = artifacts;
  state.artifactRevision = revision;

  return {
    event_id: event.id,
    course_revision: revision,
    artifact_revision: revision,
    artifacts,
    basemap_meta: mockBasemapMeta(event),
  };
}

export function mockPublishEvent(event: EventDetail): PublishEventResponse {
  const state = ensureState(event);
  if (state.status === 'ENDED') {
    throw new ApiClientError(410, 'EVENT_ENDED', '赛事已结束，无法发布。');
  }
  if (state.status === 'PUBLISHED') {
    if (state.joinCode && state.artifactRevision === event.course_revision) {
      return publishResponse(event, state);
    }
    throw new ApiClientError(
      409,
      'EVENT_ALREADY_PUBLISHED',
      '赛事已发布；如需发布新版本，请先撤回发布。',
    );
  }
  if (state.artifactRevision !== event.course_revision) {
    throw new ApiClientError(
      409,
      'ARTIFACTS_OUTDATED',
      '产物版本与当前路线版本不一致，请重新出图后再发布。',
      { course_revision: event.course_revision, artifact_revision: state.artifactRevision },
    );
  }
  const missing = RENDERED_ARTIFACTS.filter((name) => !state.artifacts[name]);
  if (missing.length > 0) {
    throw new ApiClientError(409, 'ARTIFACTS_INCOMPLETE', '整套产物不齐全，请重新出图。', {
      missing,
    });
  }

  state.status = 'PUBLISHED';
  state.joinCode = state.joinCode ?? generateJoinCode();
  state.publishedAt = Date.now();
  state.artifacts = {
    ...state.artifacts,
    [JOIN_QR]: descriptor(event.id, JOIN_QR, event.course_revision),
  };
  return publishResponse(event, state);
}

export function mockUnpublishEvent(event: EventDetail): UnpublishEventResponse {
  const state = ensureState(event);
  if (state.status !== 'PUBLISHED') {
    throw new ApiClientError(409, 'EVENT_NOT_PUBLISHED', '仅已发布赛事可撤回发布。');
  }
  if (event.registered_count > 0) {
    throw new ApiClientError(409, 'EVENT_HAS_RUNNERS', '已有选手报名，无法撤回发布。');
  }
  state.status = 'DRAFT';
  return { event_id: event.id, status: 'DRAFT' };
}

export async function mockDownloadArtifact(
  eventId: number,
  name: ArtifactName,
): Promise<{ blob: Blob; filename: string }> {
  const state = states.get(eventId);
  if (!state?.artifacts[name]) {
    throw new ApiClientError(404, 'ARTIFACT_NOT_FOUND', `赛事 ${eventId} 尚未生成 ${name}。`);
  }
  const blob = name.endsWith('.pdf') ? placeholderPdf(name) : await placeholderPng(name);
  return { blob, filename: name };
}

function escapePdfText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function placeholderPdf(name: string): Blob {
  const lines = [
    'MOCK PLACEHOLDER - NOT A REAL PRINT ARTIFACT',
    name,
    'Render and download endpoints ship with M2-2.',
  ];
  const content = lines
    .map((line, index) => `BT /F1 14 Tf 72 ${760 - index * 24} Td (${escapePdfText(line)}) Tj ET`)
    .join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return new Blob([pdf], { type: 'application/pdf' });
}

async function placeholderPng(name: string): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = 900;
  canvas.height = 600;
  const context = canvas.getContext('2d');
  if (!context) {
    throw new ApiClientError(500, 'MOCK_RENDER_FAILED', '无法创建占位图片画布。');
  }
  context.fillStyle = '#FFFFFF';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#172E2A';
  context.font = 'bold 32px sans-serif';
  context.fillText('模拟占位产物（非真实出图）', 40, 90);
  context.font = '24px sans-serif';
  context.fillText(name, 40, 150);
  context.fillText('这是显式启用的本地模拟，不是后台真实产物。', 40, 200);

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) {
    throw new ApiClientError(500, 'MOCK_RENDER_FAILED', '占位图片生成失败。');
  }
  return blob;
}
