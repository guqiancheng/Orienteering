import * as React from 'react';
import { cn } from './cn';
import './web-ui.css';

export type StatusTone = 'live' | 'success' | 'warning' | 'danger' | 'idle';

export interface StatusPulseProps extends Omit<React.HTMLAttributes<HTMLSpanElement>, 'children'> {
  label: string;
  tone?: StatusTone;
  /** 是否显示扩散脉冲；默认仅 live 状态启用，减少动态效果时由 CSS 关闭动画。 */
  pulse?: boolean;
}

/** 状态脉冲指示：圆点仅作装饰，可见文案同时传达状态，避免仅靠颜色区分。 */
export function StatusPulse({ label, tone = 'live', pulse, className, ...props }: StatusPulseProps) {
  const pulsing = pulse ?? tone === 'live';
  return (
    <span
      className={cn('tac-status', `tac-status--${tone}`, pulsing && 'tac-status--pulsing', className)}
      {...props}
    >
      <span className="tac-status__dot" aria-hidden="true" />
      <span className="tac-status__label">{label}</span>
    </span>
  );
}
