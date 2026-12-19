import { Badge } from '../../shared/ui';
import {
  describeRegistration,
  formatCoverageRatio,
  formatRmsMeters,
  type ImageRegistration,
} from './model';

export interface RegistrationPanelProps {
  mapMode?: string | null;
  registration?: ImageRegistration | null;
}

export function RegistrationPanel({ mapMode, registration }: RegistrationPanelProps) {
  const summary = describeRegistration(mapMode, registration);
  const isImage = summary.mode !== 'ONLINE';
  return (
    <div
      className="grid gap-3"
      data-testid="analysis-registration"
      data-registration-mode={summary.mode}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={summary.tone}>{summary.label}</Badge>
        {registration && isImage ? (
          <span className="text-xs text-tactical-muted tabular-nums">
            控制点 {registration.point_count} 个
          </span>
        ) : null}
      </div>
      <p className="text-sm leading-6 text-tactical-ink">{summary.summary}</p>
      <p className="text-xs leading-5 text-tactical-muted">{summary.detail}</p>
      {registration && isImage ? (
        <dl className="grid grid-cols-2 gap-2 text-xs">
          <div>
            <dt className="text-tactical-muted">RMS 误差</dt>
            <dd className="mt-0.5 font-bold tabular-nums">
              {formatRmsMeters(registration.rms_m)}
            </dd>
          </div>
          <div>
            <dt className="text-tactical-muted">变换模式</dt>
            <dd className="mt-0.5 font-bold">{registration.mode}</dd>
          </div>
          {registration.mode === 'AFFINE' ? (
            <>
              <div>
                <dt className="text-tactical-muted">条件数</dt>
                <dd className="mt-0.5 font-bold tabular-nums">
                  {registration.condition_number != null
                    ? registration.condition_number.toFixed(2)
                    : '—'}
                </dd>
              </div>
              <div>
                <dt className="text-tactical-muted">矩阵秩</dt>
                <dd className="mt-0.5 font-bold tabular-nums">{registration.rank ?? '—'}</dd>
              </div>
              <div>
                <dt className="text-tactical-muted">轨迹覆盖度</dt>
                <dd className="mt-0.5 font-bold tabular-nums">
                  {formatCoverageRatio(registration.coverage_ratio)}
                </dd>
              </div>
            </>
          ) : null}
          {registration.degraded_reason ? (
            <div className="col-span-2">
              <dt className="text-tactical-muted">降级原因</dt>
              <dd className="mt-0.5 font-bold break-all">{registration.degraded_reason}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}
    </div>
  );
}
