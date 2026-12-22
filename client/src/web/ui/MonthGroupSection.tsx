import { useId, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { cn } from './cn';

export interface MonthGroup<T> {
  /** 形如 2026-12，或未排期分组的 unscheduled。 */
  key: string;
  label: string;
  items: T[];
}

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 取 UTC 毫秒对应的 Asia/Shanghai 月份键（YYYY-MM）。 */
export function monthKeyShanghai(ms: number): string {
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS);
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function formatMonthLabel(key: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(key);
  if (!match) return key;
  return `${match[1]} 年 ${Number(match[2])} 月`;
}

export interface GroupByMonthOptions<T> {
  unscheduledLabel?: string;
  /** 额外判定为未排期的条件（例如草稿缺少排期时间）。 */
  isUnscheduled?: (item: T) => boolean;
  includeUnscheduled?: boolean;
}

/**
 * 按月分组（Asia/Shanghai 自然月，月份倒序），保持组内原有顺序；
 * 缺少有效时间戳或命中 isUnscheduled 的条目归入末尾“未排期草稿”分组。
 */
export function groupByMonth<T>(
  items: readonly T[],
  getTimestamp: (item: T) => number | null | undefined,
  options: GroupByMonthOptions<T> = {},
): Array<MonthGroup<T>> {
  const { unscheduledLabel = '未排期草稿', isUnscheduled, includeUnscheduled = true } = options;
  const buckets = new Map<string, T[]>();
  const unscheduled: T[] = [];
  for (const item of items) {
    const timestamp = getTimestamp(item);
    if (
      isUnscheduled?.(item) ||
      typeof timestamp !== 'number' ||
      !Number.isFinite(timestamp) ||
      timestamp <= 0
    ) {
      unscheduled.push(item);
      continue;
    }
    const key = monthKeyShanghai(timestamp);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(item);
    else buckets.set(key, [item]);
  }
  const sortedKeys = [...buckets.keys()].sort((left, right) =>
    left < right ? 1 : left > right ? -1 : 0,
  );
  const groups: Array<MonthGroup<T>> = sortedKeys.map((key) => ({
    key,
    label: formatMonthLabel(key),
    items: buckets.get(key) ?? [],
  }));
  if (includeUnscheduled && unscheduled.length > 0) {
    groups.push({ key: 'unscheduled', label: unscheduledLabel, items: unscheduled });
  }
  return groups;
}

export interface MonthGroupSectionProps<T> {
  groups: readonly MonthGroup<T>[];
  renderItem: (item: T, index: number) => ReactNode;
  /** 自定义整组内容（例如为表格视图包裹语义化 <table>）；不传时用 renderItem 平铺。 */
  renderGroupBody?: (items: readonly T[], group: MonthGroup<T>) => ReactNode;
  listAs?: 'div' | 'ul';
  listClassName?: string;
  defaultCollapsedKeys?: readonly string[];
  countUnit?: string;
  emptyMessage?: string;
  className?: string;
}

/** 按月分组平铺（不分页）：月份头 + 横向分割线 + 折叠/展开 + 未排期草稿分组。 */
export function MonthGroupSection<T>({
  groups,
  renderItem,
  renderGroupBody,
  listAs = 'div',
  listClassName,
  defaultCollapsedKeys = [],
  countUnit = '项',
  emptyMessage = '当前条件下没有可展示的条目。',
  className,
}: MonthGroupSectionProps<T>) {
  const baseId = useId();
  const [collapsed, setCollapsed] = useState<Set<string>>(
    () => new Set(defaultCollapsedKeys),
  );

  if (groups.length === 0) {
    return (
      <p
        className={cn(
          'rounded-xl border border-dashed border-tactical-border tac-glass p-6 text-sm leading-6 text-tactical-muted',
          className,
        )}
      >
        {emptyMessage}
      </p>
    );
  }

  const toggleGroup = (key: string) => {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <div className={cn('grid min-w-0 gap-6', className)}>
      {groups.map((group) => {
        const isCollapsed = collapsed.has(group.key);
        const bodyId = `${baseId}-${group.key}`;
        return (
          <section
            key={group.key}
            data-month-group={group.key}
            aria-label={group.label}
            className="grid min-w-0 gap-3"
          >
            <header className="flex items-center gap-3">
              <h3 className="shrink-0 text-sm font-bold tracking-wide text-tactical-ink">
                {group.label}
              </h3>
              <span
                aria-hidden="true"
                className="h-px min-w-6 flex-1 bg-tactical-divider"
                data-testid="month-group-divider"
              />
              <span className="shrink-0 rounded-md border border-tactical-border tac-control-surface px-2 py-0.5 font-mono text-xs tabular-nums text-tactical-muted">
                {group.items.length} {countUnit}
              </span>
              <button
                type="button"
                aria-expanded={!isCollapsed}
                aria-controls={bodyId}
                onClick={() => toggleGroup(group.key)}
                className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-lg border border-tactical-border tac-glass-nested px-2 text-xs font-bold text-tactical-muted transition-colors hover:text-tactical-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
              >
                {isCollapsed ? '展开' : '折叠'}
                <ChevronDown
                  size={14}
                  aria-hidden="true"
                  className={cn('transition-transform', isCollapsed && '-rotate-90')}
                />
              </button>
            </header>
            {isCollapsed ? null : (
              <div id={bodyId} className="min-w-0">
                {renderGroupBody ? (
                  renderGroupBody(group.items, group)
                ) : listAs === 'ul' ? (
                  <ul className={listClassName}>
                    {group.items.map((item, index) => (
                      <li key={index}>{renderItem(item, index)}</li>
                    ))}
                  </ul>
                ) : (
                  <div className={listClassName}>
                    {group.items.map((item, index) => (
                      <div key={index}>{renderItem(item, index)}</div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
