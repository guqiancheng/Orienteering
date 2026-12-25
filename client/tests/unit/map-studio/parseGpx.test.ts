import { describe, expect, it } from 'vitest';
import * as paperModule from 'paper';
import { parseGpxText } from '../../../src/web/map-studio/parseGpx';

const paper = ((paperModule as unknown as { default?: paper.PaperScope }).default ?? paperModule) as paper.PaperScope;

type NodeSpec = { tag: string; lat?: string; lon?: string; text?: string; children?: NodeSpec[] };
function node(spec: NodeSpec): Element {
  const children = (spec.children ?? []).map(node);
  return {
    getAttribute: (name: string) => name === 'lat' ? spec.lat ?? null : name === 'lon' ? spec.lon ?? null : null,
    textContent: spec.text ?? null,
    getElementsByTagName: (tag: string) => descendants(children, tag),
    tagName: spec.tag,
  } as unknown as Element;
}
function descendants(children: Element[], tag: string): Element[] {
  return children.flatMap((child) => [
    ...(child.tagName === tag ? [child] : []),
    ...Array.from(child.getElementsByTagName(tag)),
  ]);
}
function documentFor(...children: NodeSpec[]): (text: string) => Document {
  const root = children.map(node);
  return () => ({ getElementsByTagName: (tag: string) => descendants(root, tag) }) as unknown as Document;
}
const point = (tag: string, lat: string, lon: string, children?: NodeSpec[]): NodeSpec => ({ tag, lat, lon, children });

describe('parseGpxText', () => {
  it('preserves segment order, skips invalid later points and bounds tracks and waypoints', () => {
    const parseXml = documentFor({ tag: 'gpx', children: [
      { tag: 'trkseg', children: [point('trkpt', '30', '120'), point('trkpt', '30.001', '120.002'), point('trkpt', 'bad', '2')] },
      { tag: 'trkseg' },
      { tag: 'trkseg', children: [point('trkpt', '29.999', '119.999')] },
      point('wpt', '30.002', '120.003', [{ tag: 'name', text: ' A ' }]),
      point('wpt', '30', '120'), point('wpt', 'bad', '120'),
    ] });
    const data = parseGpxText('sample', 4000, paper, parseXml);
    expect(data.segments.map((s) => s.length)).toEqual([2, 1]);
    expect(data.segments[0][0].x).toBe(0);
    expect(data.segments[0][1].x).toBeCloseTo(192.81189589811808);
    expect(data.segments[0][1].y).toBeCloseTo(-111.32000000013605);
    expect(data.segments[1][0].x).toBeCloseTo(-96.40594794974405);
    expect(data.waypoints.map((w) => w.name)).toEqual(['A', 'WPT']);
    expect(data.bbox?.x).toBeCloseTo(-96.40594794974405);
    expect(data.bbox?.y).toBeCloseTo(-222.6399999998766);
    expect(data.bbox?.width).toBeCloseTo(385.62379179760615);
    expect(data.bbox?.height).toBeCloseTo(333.96000000001266);
  });

  it('uses route points when no segment exists and applies the supplied scale', () => {
    const xml = documentFor({ tag: 'rte', children: [point('rtept', '0', '0'), point('rtept', '1', '2')] });
    const data = parseGpxText('route', 8000, paper, xml);
    expect(data.segments[0].map((p) => [p.x, p.y])).toEqual([[0, -0], [111320, -55660]]);
    expect([data.bbox?.x, data.bbox?.y, data.bbox?.width, data.bbox?.height]).toEqual([0, -55660, 111320, 55660]);
  });

  it('handles waypoints alone and unsegmented track points', () => {
    const waypoints = parseGpxText('', 4000, paper, documentFor(point('wpt', '1', '2'), point('wpt', '2', '3')));
    expect(waypoints.segments).toEqual([]);
    expect(waypoints.waypoints.map((w) => w.name)).toEqual(['WPT', 'WPT']);
    expect(waypoints.bbox?.width).toBeCloseTo(111303.04542480948);
    const track = parseGpxText('', 4000, paper, documentFor(point('trkpt', '0', '0'), point('trkpt', '0', '1')));
    expect(track.segments[0].map((p) => p.x)).toEqual([0, 111320]);
  });

  it('retains errors for malformed XML, missing points and an invalid first point', () => {
    expect(() => parseGpxText('', 4000, paper, documentFor({ tag: 'parsererror' }))).toThrow('XML 格式不合法');
    expect(() => parseGpxText('', 4000, paper, documentFor({ tag: 'gpx' }))).toThrow('未找到 trkpt / rtept / wpt 点');
    expect(() => parseGpxText('', 4000, paper, documentFor(point('trkpt', 'bad', '1'), point('trkpt', '2', '3')))).toThrow('GPX 坐标无效');
  });
});
