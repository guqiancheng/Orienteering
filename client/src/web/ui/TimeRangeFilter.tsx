import { useId } from 'react';
import { CalendarRange } from 'lucide-react';
import { cn } from './cn';
import { TacticalSelect } from './TacticalSelect';

export type TimeRangePreset = 'ALL' | 'TODAY' | '7D' | '30D' | 'QUARTER' | 'YEAR' | 'CUSTOM';

export interface TimeRangeSelection {
  preset: TimeRangePreset;
  /** 时间依据字段标识，由调用方定义（如 created / published / ended）。 */
  basis: string;
  /** 自定义起始日期（Asia/Shanghai 自然日，YYYY-MM-DD）。 */
  customStart: string;
  /** 自定义结束日期（Asia/Shanghai 自然日，YYYY-MM-DD，含当日）。 */
  customEnd: string;
}

export interface ResolvedTimeRange {
  /** 起始 UTC 毫秒（含）。 */
  start: number | null;
  /** 结束 UTC 毫秒（不含）。 */
  end: number | null;
}

export interface TimeRangeBasisOption {
  value: string;
  label: string;
}

export const DEFAULT_TIME_RANGE: TimeRangeSelection = {
  preset: 'ALL',
  basis: 'created',
  customStart: '',
  customEnd: '',
};

export const TIME_RANGE_PRESETS: readonly { value: TimeRangePreset; label: string }[] = [
  { value: 'ALL', label: '全部时间' },
  { value: 'TODAY', label: '今日' },
  { value: '7D', label: '近 7 天' },
  { value: '30D', label: '近 30 天' },
  { value: 'QUARTER', label: '本季度' },
  { value: 'YEAR', label: '今年' },
  { value: 'CUSTOM', label: '自定义' },
];

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 将 YYYY-MM-DD 解析为 Asia/Shanghai 当日 00:00 对应的 UTC 毫秒；非法日期返回 null。 */
export function shanghaiDateStartMs(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const utcMidnight = Date.UTC(year, month - 1, day);
  const check = new Date(utcMidnight);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }
  return utcMidnight - SHANGHAI_OFFSET_MS;
}

function shanghaiParts(nowMs: number): { year: number; month: number; day: number } {
  const shifted = new Date(nowMs + SHANGHAI_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
  };
}

/** 返回 now 所在 Asia/Shanghai 自然日 00:00 的 UTC 毫秒。 */
export function shanghaiTodayStartMs(nowMs: number): number {
  const { year, month, day } = shanghaiParts(nowMs);
  return Date.UTC(year, month, day) - SHANGHAI_OFFSET_MS;
}

/** 将快捷预设或自定义日期解析为 UTC 毫秒区间（结束为开区间）。 */
export function resolveTimeRange(
  selection: TimeRangeSelection,
  nowMs: number = Date.now(),
): ResolvedTimeRange {
  if (selection.preset === 'ALL') return { start: null, end: null };
  const todayStart = shanghaiTodayStartMs(nowMs);
  const { year, month } = shanghaiParts(nowMs);
  switch (selection.preset) {
    case 'TODAY':
      return { start: todayStart, end: todayStart + DAY_MS };
    case '7D':
      return { start: todayStart - 6 * DAY_MS, end: todayStart + DAY_MS };
    case '30D':
      return { start: todayStart - 29 * DAY_MS, end: todayStart + DAY_MS };
    case 'QUARTER': {
      const quarterStartMonth = Math.floor(month / 3) * 3;
      return {
        start: Date.UTC(year, quarterStartMonth, 1) - SHANGHAI_OFFSET_MS,
        end: Date.UTC(year, quarterStartMonth + 3, 1) - SHANGHAI_OFFSET_MS,
      };
    }
    case 'YEAR':
      return {
        start: Date.UTC(year, 0, 1) - SHANGHAI_OFFSET_MS,
        end: Date.UTC(year + 1, 0, 1) - SHANGHAI_OFFSET_MS,
      };
    case 'CUSTOM': {
      const start = shanghaiDateStartMs(selection.customStart);
      const endStart = shanghaiDateStartMs(selection.customEnd);
      return { start, end: endStart === null ? null : endStart + DAY_MS };
    }
    default:
      return { start: null, end: null };
  }
}

/** 判断时间戳是否落在给定区间内；区间为空（全空）时恒匹配。 */
export function withinTimeRange(
  timestamp: number | null | undefined,
  range: ResolvedTimeRange,
): boolean {
  if (range.start === null && range.end === null) return true;
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return false;
  if (range.start !== null && timestamp < range.start) return false;
  if (range.end !== null && timestamp >= range.end) return false;
  return true;
}

/** 自定义起止日期是否倒置。 */
export function isCustomRangeInverted(selection: TimeRangeSelection): boolean {
  if (selection.preset !== 'CUSTOM') return false;
  const start = shanghaiDateStartMs(selection.customStart);
  const end = shanghaiDateStartMs(selection.customEnd);
  return start !== null && end !== null && start > end;
}

export interface TimeRangeFilterProps {
  value: TimeRangeSelection;
  onChange: (next: TimeRangeSelection) => void;
  basisOptions: readonly TimeRangeBasisOption[];
  hits: number;
  total: number;
  unit?: string;
  disabled?: boolean;
  className?: string;
}

const PILL_BASE =
  'min-h-9 rounded-lg border px-3 py-1 text-xs font-bold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus disabled:cursor-not-allowed disabled:opacity-50';
const PILL_ACTIVE = 'border-tactical-accent tac-control-surface text-tactical-accent';
const PILL_IDLE =
  'border-tactical-border tac-glass-nested text-tactical-muted hover:text-tactical-ink';

/** 公共时间筛选：快捷预设 + 自定义 Asia/Shanghai 日期 + 时间依据切换 + 命中计数。 */
export function TimeRangeFilter({
  value,
  onChange,
  basisOptions,
  hits,
  total,
  unit = '场',
  disabled = false,
  className,
}: TimeRangeFilterProps) {
  const id = useId();
  const inverted = isCustomRangeInverted(value);
  const dateInputClass =
    'min-h-10 rounded-lg border border-tactical-border tac-control-surface px-3 text-sm font-semibold text-tactical-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus disabled:cursor-not-allowed disabled:opacity-50';

  return (
    <div
      role="group"
      aria-label="时间筛选"
      data-testid="time-range-filter"
      className={cn(
        'grid gap-3 rounded-xl border border-tactical-border tac-glass-nested p-3',
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-bold text-tactical-muted">
          <CalendarRange size={14} aria-hidden="true" />
          时间筛选
        </span>
        <div role="group" aria-label="快捷时间预设" className="flex flex-wrap items-center gap-1.5">
          {TIME_RANGE_PRESETS.map((preset) => {
            const active = value.preset === preset.value;
            return (
              <button
                key={preset.value}
                type="button"
                aria-pressed={active}
                disabled={disabled}
                onClick={() => onChange({ ...value, preset: preset.value })}
                className={cn(PILL_BASE, active ? PILL_ACTIVE : PILL_IDLE)}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <label htmlFor={`${id}-basis`} className="text-xs font-bold text-tactical-muted">
            时间依据
          </label>
          <TacticalSelect
            id={`${id}-basis`}
            aria-label="时间依据"
            size="sm"
            disabled={disabled}
            value={value.basis}
            options={basisOptions.map((option) => ({ value: option.value, label: option.label }))}
            onChange={(basis) => onChange({ ...value, basis })}
          />
        </div>
      </div>

      {value.preset === 'CUSTOM' ? (
        <div className="flex flex-wrap items-end gap-3">
          <div className="grid gap-1">
            <label htmlFor={`${id}-start`} className="text-xs font-bold text-tactical-muted">
              开始日期
            </label>
            <input
              id={`${id}-start`}
              type="date"
              value={value.customStart}
              disabled={disabled}
              onChange={(event) => onChange({ ...value, customStart: event.target.value })}
              className={dateInputClass}
            />
          </div>
          <span aria-hidden="true" className="pb-2 text-sm text-tactical-muted">
            →
          </span>
          <div className="grid gap-1">
            <label htmlFor={`${id}-end`} className="text-xs font-bold text-tactical-muted">
              结束日期
            </label>
            <input
              id={`${id}-end`}
              type="date"
              value={value.customEnd}
              disabled={disabled}
              onChange={(event) => onChange({ ...value, customEnd: event.target.value })}
              className={dateInputClass}
            />
          </div>
          <span className="pb-2 text-xs leading-5 text-tactical-muted">
            按 Asia/Shanghai（UTC+8）自然日筛选，结束日期含当日。
          </span>
        </div>
      ) : null}

      {inverted ? (
        <p role="alert" className="text-xs font-bold text-tactical-danger">
          开始日期不能晚于结束日期。
        </p>
      ) : null}

      <p role="status" className="text-xs text-tactical-muted tabular-nums">
        命中 <strong className="font-bold text-tactical-accent">{hits}</strong> / {total} {unit}
      </p>
    </div>
  );
}
