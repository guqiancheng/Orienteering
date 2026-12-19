import { Badge } from '../../shared/ui';
import {
  detourRatioTone,
  formatDetourRatio,
  formatLegInterval,
  type LegDetourStat,
} from './model';

function formatDistance(meters?: number | null): string {
  if (typeof meters !== 'number' || !Number.isFinite(meters) || meters < 0) return '—';
  if (meters >= 1000) return `${(meters / 1000).toFixed(2)} km`;
  return `${Math.round(meters)} m`;
}

export function LegDetourTable({
  detours,
  controlCount,
}: {
  detours: LegDetourStat[];
  controlCount: number;
}) {
  if (detours.length === 0) {
    return (
      <p className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
        暂无分段绕行统计（需要含完整打卡区间与轨迹的样本）。
      </p>
    );
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-left text-sm">
        <thead>
          <tr className="border-b border-tactical-border text-tactical-muted">
            <th scope="col" className="py-2 pr-4">
              赛段
            </th>
            <th scope="col" className="py-2 pr-4">
              区间
            </th>
            <th scope="col" className="py-2 pr-4">
              样本
            </th>
            <th scope="col" className="py-2 pr-4">
              直线距离
            </th>
            <th scope="col" className="py-2 pr-4">
              平均轨迹距离
            </th>
            <th scope="col" className="py-2 pr-4">
              最大轨迹距离
            </th>
            <th scope="col" className="py-2 pr-4">
              绕行系数
            </th>
          </tr>
        </thead>
        <tbody>
          {detours.map((detour) => {
            const tone = detourRatioTone(detour.detour_ratio);
            return (
              <tr
                key={detour.leg_index}
                className="border-b border-tactical-divider last:border-b-0"
                data-leg-index={detour.leg_index}
              >
                <td className="py-3 pr-4 tabular-nums">{detour.leg_index}</td>
                <td className="py-3 pr-4">
                  {formatLegInterval(detour, controlCount)}
                </td>
                <td className="py-3 pr-4 tabular-nums">{detour.sample_count}</td>
                <td className="py-3 pr-4 tabular-nums">
                  {formatDistance(detour.direct_distance_m)}
                </td>
                <td className="py-3 pr-4 tabular-nums">
                  {formatDistance(detour.avg_track_distance_m)}
                </td>
                <td className="py-3 pr-4 tabular-nums">
                  {formatDistance(detour.max_track_distance_m)}
                </td>
                <td className="py-3 pr-4">
                  <span className="inline-flex items-center gap-2">
                    <span className="font-bold tabular-nums">
                      {formatDetourRatio(detour.detour_ratio)}
                    </span>
                    {tone === 'warning' || tone === 'danger' ? (
                      <Badge tone={tone}>绕行偏高</Badge>
                    ) : null}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
