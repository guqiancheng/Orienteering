import * as React from 'react';
import { cn } from './cn';
import './web-ui.css';

export type MetricTone = 'default' | 'magenta' | 'green' | 'amber' | 'danger';

export interface MetricTileProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'children'> {
  label: string;
  value: React.ReactNode;
  unit?: string;
  hint?: string;
  tone?: MetricTone;
}

/** 暗黑战术 HUD 遥测格：等宽数字、顶部微光强调线，状态不单靠颜色（由 label / hint 文本承载）。 */
export const MetricTile = React.forwardRef<HTMLDivElement, MetricTileProps>(function MetricTile(
  { label, value, unit, hint, tone = 'magenta', className, ...props },
  ref,
) {
  return (
    <div ref={ref} className={cn('tac-metric', `tac-metric--${tone}`, className)} {...props}>
      <span className="tac-metric__label">{label}</span>
      <div className="tac-metric__reading">
        <span className="tac-metric__value">{value}</span>
        {unit ? <span className="tac-metric__unit">{unit}</span> : null}
      </div>
      {hint ? <span className="tac-metric__hint">{hint}</span> : null}
    </div>
  );
});
