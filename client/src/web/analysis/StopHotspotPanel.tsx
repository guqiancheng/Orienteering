import { formatPauseMs, type StopHotspot } from './model';

export function StopHotspotPanel({ hotspots }: { hotspots: StopHotspot[] }) {
  if (hotspots.length === 0) {
    return (
      <p className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
        暂无停顿热点（停留 ≥ 10 秒且半径 ≤ 8 米才会被聚合为停顿热点）。
      </p>
    );
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-left text-sm">
        <thead>
          <tr className="border-b border-tactical-border text-tactical-muted">
            <th scope="col" className="py-2 pr-4">
              序号
            </th>
            <th scope="col" className="py-2 pr-4">
              位置（GCJ-02）
            </th>
            <th scope="col" className="py-2 pr-4">
              停留次数
            </th>
            <th scope="col" className="py-2 pr-4">
              平均停留
            </th>
          </tr>
        </thead>
        <tbody>
          {hotspots.map((hotspot, index) => (
            <tr
              key={`${hotspot.lng_gcj02}-${hotspot.lat_gcj02}-${index}`}
              className="border-b border-tactical-divider last:border-b-0"
              data-hotspot-index={index}
            >
              <td className="py-2.5 pr-4 tabular-nums">{index + 1}</td>
              <td className="py-2.5 pr-4 tabular-nums">
                {hotspot.lng_gcj02.toFixed(6)}, {hotspot.lat_gcj02.toFixed(6)}
              </td>
              <td className="py-2.5 pr-4 tabular-nums">{hotspot.count}</td>
              <td className="py-2.5 pr-4 tabular-nums">
                {formatPauseMs(hotspot.avg_pause_ms)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
