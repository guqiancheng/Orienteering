export interface GpxData {
  segments: paper.Point[][];
  waypoints: Array<{ pos: paper.Point; name: string }>;
  bbox: paper.Rectangle | null;
}

export function parseGpxText(
  text: string,
  mapScale: number,
  paper: Pick<paper.PaperScope, 'Point' | 'Rectangle'>,
  parseXml: (text: string) => Document = (value) => new DOMParser().parseFromString(value, 'application/xml'),
): GpxData {
  const doc = parseXml(text);
  const perr = doc.getElementsByTagName('parsererror');
  if (perr && perr.length) throw new Error('XML 格式不合法');
  const trkpts = Array.from(doc.getElementsByTagName('trkpt'));
  const rtepts = Array.from(doc.getElementsByTagName('rtept'));
  const wpts = Array.from(doc.getElementsByTagName('wpt'));
  if (!trkpts.length && !rtepts.length && !wpts.length) {
    throw new Error('未找到 trkpt / rtept / wpt 点');
  }
  const first = trkpts[0] || rtepts[0] || wpts[0];
  const lat0 = Number.parseFloat(first.getAttribute('lat') || '');
  const lon0 = Number.parseFloat(first.getAttribute('lon') || '');
  if (Number.isNaN(lat0) || Number.isNaN(lon0)) throw new Error('GPX 坐标无效');
  const cosLat = Math.cos((lat0 * Math.PI) / 180);
  const k = 4000 / mapScale;
  const toWorld = (el: Element): paper.Point | null => {
    const lat = Number.parseFloat(el.getAttribute('lat') || '');
    const lon = Number.parseFloat(el.getAttribute('lon') || '');
    if (Number.isNaN(lat) || Number.isNaN(lon)) return null;
    const xm = (lon - lon0) * 111320 * cosLat;
    const ym = -(lat - lat0) * 111320;
    return new paper.Point(xm * k, ym * k);
  };
  const segments: paper.Point[][] = [];
  for (const seg of Array.from(doc.getElementsByTagName('trkseg'))) {
    const pts = Array.from(seg.getElementsByTagName('trkpt'))
      .map(toWorld)
      .filter((p): p is paper.Point => p !== null);
    if (pts.length) segments.push(pts);
  }
  if (!segments.length && rtepts.length) {
    const pts = rtepts.map(toWorld).filter((p): p is paper.Point => p !== null);
    if (pts.length) segments.push(pts);
  }
  if (!segments.length && trkpts.length) {
    const pts = trkpts.map(toWorld).filter((p): p is paper.Point => p !== null);
    if (pts.length) segments.push(pts);
  }
  const waypoints: Array<{ pos: paper.Point; name: string }> = [];
  for (const w of wpts) {
    const pos = toWorld(w);
    if (!pos) continue;
    const nameEl = w.getElementsByTagName('name')[0];
    waypoints.push({
      pos,
      name: (nameEl && nameEl.textContent && nameEl.textContent.trim()) || 'WPT',
    });
  }
  let box: paper.Rectangle | null = null;
  for (const seg of segments) {
    for (const p of seg) {
      box = box ? box.include(p) : new paper.Rectangle(p.x, p.y, 0, 0);
    }
  }
  for (const wp of waypoints) {
    box = box
      ? box.include(wp.pos)
      : new paper.Rectangle(wp.pos.x, wp.pos.y, 0, 0);
  }
  return { segments, waypoints, bbox: box };
}
