import { cn } from './cn';

export type EventFormatTagValue = 'STANDARD' | 'MICRO' | 'SCORE' | 'NIGHT';

export interface FormatTagOption {
  value: EventFormatTagValue;
  label: string;
  hint: string;
}

export const FORMAT_TAG_LABELS: Record<EventFormatTagValue, string> = {
  STANDARD: '标准赛',
  MICRO: '百米赛',
  SCORE: '积分赛',
  NIGHT: '夜间赛',
};

export const FORMAT_TAG_OPTIONS: readonly FormatTagOption[] = [
  { value: 'STANDARD', label: '标准赛', hint: '常规点序定向赛，按顺序打卡并计算用时。' },
  { value: 'MICRO', label: '百米赛', hint: '短距离高密度点位，常用于校园与广场。' },
  { value: 'SCORE', label: '积分赛', hint: '自由选择点位累计积分，仅作分类元数据。' },
  { value: 'NIGHT', label: '夜间赛', hint: '低照度环境赛事，便于列表识别与筛选。' },
];

const FORMAT_TAG_CLASS: Record<EventFormatTagValue, string> = {
  STANDARD: 'border-tactical-border text-tactical-muted',
  MICRO: 'border-tactical-accent text-tactical-accent',
  SCORE: 'border-tactical-amber text-tactical-amber',
  NIGHT: 'border-tactical-border-strong text-tactical-ink',
};

export function normalizeFormatTag(value?: string | null): EventFormatTagValue {
  if (value === 'MICRO' || value === 'SCORE' || value === 'NIGHT') return value;
  return 'STANDARD';
}

/** 赛制标签徽章：仅作分类元数据展示，不改变计分与判卡规则。 */
export function FormatTagBadge({
  tag,
  className,
}: {
  tag?: string | null;
  className?: string;
}) {
  const normalized = normalizeFormatTag(tag);
  return (
    <span
      data-format-tag={normalized}
      className={cn(
        'inline-flex shrink-0 items-center whitespace-nowrap rounded-md border tac-control-surface px-2 py-0.5 text-xs font-bold',
        FORMAT_TAG_CLASS[normalized],
        className,
      )}
    >
      {FORMAT_TAG_LABELS[normalized]}
    </span>
  );
}
