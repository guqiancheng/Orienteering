import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { changeReplayMap, PersonalTrackCanvas } from '../../../src/web/pages/AthleteRecordDetailPage';
import { buildReplayTrack, replayFrameAt, wgs84ToGcj02 } from '../../../src/web/analysis';
import { loadAmap } from '../../../src/web/amap/loader';

describe('个人复盘底图', () => {
  const replay = buildReplayTrack({
    event_id: 2, owner_type: 'RACE', owner_id: 1, track_status: 'UPLOADED',
    segments: [{
      id: 1, event_id: 2, owner_type: 'RACE', owner_id: 1, segment_key: 'one',
      segment_seq: 1, start_boot_id: 'boot', start_elapsed_ms: 0, uploaded_at: 1,
      content_sha256: '', point_count: 2, cleaned_point_count: 2, total_distance_m: 12,
      points: [{ lng_wgs84: 116, lat_wgs84: 40, elapsed_ms: 0 },
        { lng_wgs84: 116.0001, lat_wgs84: 40, elapsed_ms: 1000 }],
    }],
  });
  function render(degraded: boolean) {
    return renderToStaticMarkup(<PersonalTrackCanvas replay={replay} frame={replayFrameAt(replay, 0)}
      stops={[{ lngGcj02: 116, latGcj02: 40, durationMs: 5000, pointCount: 3 }]}
      checkpoints={[{ kind: 'START', seq: 0, image_x: 0.25, image_y: 0.5 }]}
      image={{ url: 'map.png', opacity: 0.65, degraded }}
      projection={{ width: 400, height: 300, project: (x, y) => ({ x, y }) }} />);
  }
  it('将回放位置转换为 GCJ-02 后投影，图片与点位共用像素视口', () => {
    const html = render(false);
    const [lng, lat] = wgs84ToGcj02(116, 40);
    expect(html).toContain('href="map.png"');
    expect(html).toContain('cx="100" cy="150"');
    expect(html).toContain('cx="' + lng + '" cy="' + lat + '"');
    expect(html).toContain('data-track-group');
    expect(html).toContain('data-stop-point');
  });
  it('配准降级时仅保留图片与原始图片点位', () => {
    const html = render(true);
    expect(html).toContain('href="map.png"');
    expect(html).toContain('cx="100" cy="150"');
    expect(html).not.toMatch(/data-track-group|data-stop-point|personal-track-replay-marker/);
  });
  it('无 Key 和加载失败回退后可切回真实底图并保留透明度', async () => {
    await expect(loadAmap({ key: '' })).rejects.toMatchObject({ code: 'AMAP_KEY_MISSING' });
    const adjusted = changeReplayMap({ real: true, opacity: 0.65, notice: '' }, { type: 'opacity', value: 0.4 });
    const fallback = changeReplayMap(adjusted, { type: 'failed' });
    expect(fallback.real).toBe(false);
    expect(fallback.notice).toContain('纯轨迹画布');
    expect(changeReplayMap(fallback, { type: 'toggle' })).toEqual(adjusted);
  });
});
