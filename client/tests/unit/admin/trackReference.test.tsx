import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { components } from '../../../src/shared/api/schema';
import TrackReferenceCard, {
  TrackReferenceDetails,
  buildTrackPreview,
  describeBreakReason,
  describeDegradedReason,
  formatTrackDistanceM,
  missingSegmentKeys,
  summarizeTrackReference,
} from '../../../src/mobile/pages/admin/TrackReferenceCard';

type TrackReferenceResponse = components['schemas']['TrackReferenceResponse'];
type TrackSegmentDetail = components['schemas']['TrackSegmentDetail'];

function segment(
  id: number,
  segmentKey: string,
  segmentSeq: number,
  points: { lng: number; lat: number }[],
  overrides: Partial<TrackSegmentDetail> = {},
): TrackSegmentDetail {
  return {
    id,
    owner_type: 'RACE',
    owner_id: 55,
    event_id: 9,
    segment_key: segmentKey,
    segment_seq: segmentSeq,
    start_boot_id: `boot-${segmentSeq}`,
    start_elapsed_ms: 0,
    content_sha256: 'fixture',
    point_count: points.length,
    cleaned_point_count: points.length,
    total_distance_m: 120,
    uploaded_at: 1_700_000_000_000,
    break_before: false,
    break_reason: null,
    points: points.map((point, index) => ({
      lng_wgs84: point.lng,
      lat_wgs84: point.lat,
      accuracy_m: 5,
      elapsed_ms: index * 1000,
    })),
    ...overrides,
  };
}

function reference(overrides: Partial<TrackReferenceResponse> = {}): TrackReferenceResponse {
  return {
    run_id: 55,
    event_id: 9,
    athlete_id: 7,
    entry_mode: 'MEMBER',
    track_status: 'UPLOADED',
    expected_track_segments: ['dev1:boot-1:0'],
    segments: [segment(1, 'dev1:boot-1:0', 1, [
      { lng: 116.39, lat: 39.9 },
      { lng: 116.391, lat: 39.901 },
    ])],
    registration: {
      mode: 'SIMILARITY',
      point_count: 3,
      matrix: [[1, 0, 10], [0, 1, 20]],
      rms_m: 0.42,
      coverage_ratio: 0.8,
      degraded_reason: null,
      condition_number: null,
      rank: null,
    },
    ...overrides,
  };
}

describe('track reference helpers', () => {
  it('reports missing expected segments and aggregates segment statistics', () => {
    const data = reference({
      expected_track_segments: ['dev1:boot-1:0', 'dev1:boot-1:1', 'dev2:boot-2:0'],
      segments: [
        segment(1, 'dev1:boot-1:0', 1, [
          { lng: 116.39, lat: 39.9 },
          { lng: 116.391, lat: 39.901 },
        ], { total_distance_m: 250 }),
        segment(2, 'dev2:boot-2:0', 2, [
          { lng: 116.392, lat: 39.902 },
          { lng: 116.393, lat: 39.903 },
          { lng: 116.394, lat: 39.904 },
        ], {
          total_distance_m: 1750,
          break_before: true,
          break_reason: 'DEVICE_CHANGE',
        }),
      ],
    });

    expect(missingSegmentKeys(data)).toEqual(['dev1:boot-1:1']);
    expect(summarizeTrackReference(data)).toEqual({
      segmentCount: 2,
      pointCount: 5,
      totalDistanceM: 2000,
      breakCount: 1,
      missingSegments: ['dev1:boot-1:1'],
    });
  });

  it('treats absent expected segments as complete rather than missing', () => {
    expect(missingSegmentKeys({ segments: [] })).toEqual([]);
    expect(missingSegmentKeys({ expected_track_segments: null, segments: [] })).toEqual([]);
  });

  it('maps degraded and gap reasons with a neutral fallback', () => {
    expect(describeDegradedReason('NO_BASE_IMAGE')).toBe('赛事缺少底图');
    expect(describeDegradedReason('INSUFFICIENT_CONTROL_POINTS')).toBe('有效控制点不足 3 个');
    expect(describeDegradedReason('LOW_COVERAGE')).toBe('控制点覆盖范围不足');
    expect(describeDegradedReason('UNKNOWN_CODE')).toBe('配准条件不足');
    expect(describeBreakReason('BOOT_CHANGE')).toBe('重启断档');
    expect(describeBreakReason(null)).toBe('轨迹不连续');
  });

  it('formats distances in metres and kilometres', () => {
    expect(formatTrackDistanceM(0)).toBe('0 m');
    expect(formatTrackDistanceM(950.4)).toBe('950 m');
    expect(formatTrackDistanceM(2000)).toBe('2.00 km');
    expect(formatTrackDistanceM(null)).toBe('—');
  });
});

describe('track preview geometry', () => {
  it('keeps segments as separate paths and projects north upward inside the view box', () => {
    const preview = buildTrackPreview([
      segment(1, 'a', 1, [
        { lng: 116.39, lat: 39.9 },
        { lng: 116.391, lat: 39.901 },
      ]),
      segment(2, 'b', 2, [
        { lng: 116.392, lat: 39.902 },
        { lng: 116.393, lat: 39.903 },
      ], { break_before: true }),
    ]);

    expect(preview).not.toBeNull();
    expect(preview?.paths).toHaveLength(2);
    expect(preview?.renderedPointCount).toBe(4);
    expect(preview?.start).not.toBeNull();
    expect(preview?.end).not.toBeNull();
    expect(preview?.start?.x).toBeLessThan(preview?.end?.x ?? 0);
    expect(preview?.start?.y).toBeGreaterThan(preview?.end?.y ?? Number.POSITIVE_INFINITY);
    for (const path of preview?.paths ?? []) {
      const numbers = [...path.matchAll(/-?\d+(?:\.\d+)?/g)].map((match) => Number(match[0]));
      expect(numbers.length % 2).toBe(0);
      for (let index = 0; index < numbers.length; index += 2) {
        expect(numbers[index]).toBeGreaterThanOrEqual(14);
        expect(numbers[index]).toBeLessThanOrEqual(306);
        expect(numbers[index + 1]).toBeGreaterThanOrEqual(14);
        expect(numbers[index + 1]).toBeLessThanOrEqual(166);
      }
    }
  });

  it('draws a single-point track and returns null when no usable points exist', () => {
    const single = buildTrackPreview([segment(1, 'a', 1, [{ lng: 116.39, lat: 39.9 }])]);
    expect(single?.paths).toEqual(['M 160 90 L 160 90']);
    expect(single?.start).toEqual(single?.end);

    expect(buildTrackPreview([])).toBeNull();
    expect(buildTrackPreview(undefined)).toBeNull();
    expect(
      buildTrackPreview([
        segment(1, 'a', 1, [{ lng: Number.NaN, lat: 39.9 }]),
      ]),
    ).toBeNull();
  });

  it('decimates very long tracks while retaining the final point', () => {
    const points = Array.from({ length: 3000 }, (_, index) => ({
      lng: 116.39 + index * 0.00001,
      lat: 39.9 + index * 0.000005,
    }));
    const preview = buildTrackPreview([segment(1, 'a', 1, points)]);
    expect(preview).not.toBeNull();
    expect(preview?.renderedPointCount ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(601);
    expect(preview?.renderedPointCount ?? 0).toBeGreaterThan(300);
    expect(preview?.paths[0]?.split(' L ')).toHaveLength(preview?.renderedPointCount ?? -1);
  });
});

describe('track reference read-only rendering', () => {
  it('shows missing segments, registration precision and the no-basemap hint', () => {
    const uploaded = renderToStaticMarkup(
      <TrackReferenceDetails
        data={reference({
          expected_track_segments: ['dev1:boot-1:0', 'dev1:boot-1:1'],
        })}
      />,
    );
    expect(uploaded).toContain('缺失分段：dev1:boot-1:1（共 1 段未上传）');
    expect(uploaded).toContain('IMAGE 像素配准：相似变换（3 点）');
    expect(uploaded).toContain('0.42 m');
    expect(uploaded).toContain('80.0%');
    expect(uploaded).toContain('role="img"');
    expect(uploaded).toContain('不参与判分');

    const online = renderToStaticMarkup(
      <TrackReferenceDetails data={reference({ registration: null, segments: [] })} />,
    );
    expect(online).toContain('当前赛事未启用 IMAGE 底图，无像素配准信息');

    const degraded = renderToStaticMarkup(
      <TrackReferenceDetails
        data={reference({
          registration: {
            mode: 'DEGRADED',
            point_count: 2,
            matrix: [],
            degraded_reason: 'INSUFFICIENT_CONTROL_POINTS',
          },
        })}
      />,
    );
    expect(degraded).toContain('IMAGE 配准已降级：有效控制点不足 3 个（INSUFFICIENT_CONTROL_POINTS）');

    const lightweight = renderToStaticMarkup(
      <TrackReferenceDetails
        data={reference({
          entry_mode: 'LIGHTWEIGHT',
          track_status: 'NONE',
          expected_track_segments: null,
          segments: [],
          registration: null,
        })}
      />,
    );
    expect(lightweight).toContain('该选手为轻量模式，不记录连续轨迹');
  });

  it('keeps the judging rules disclaimer visible while the card loads', () => {
    const html = renderToStaticMarkup(<TrackReferenceCard runId={55} token="fixture-token" />);
    expect(html).toContain('选手轨迹辅助参考');
    expect(html).toContain('不改变 GPS/OCR 判分与人工裁决规则');
    expect(html).toContain('正在读取选手轨迹辅助参考');
  });
});
