import { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { cn } from './cn';

export interface PaginationResult<T> {
  page: number;
  pageCount: number;
  pageItems: T[];
  total: number;
  showAll: boolean;
  setPage: (page: number) => void;
  toggleShowAll: () => void;
  reset: () => void;
}

/** 前端内存分页 Hook：支持筛选后自动回到第 1 页与「显示全部」切换。 */
export function usePagination<T>(
  items: readonly T[],
  pageSize = 10,
): PaginationResult<T> {
  const [page, setPageState] = useState(1);
  const [showAll, setShowAll] = useState(false);
  const safeSize = Math.max(1, pageSize);
  const pageCount = Math.max(1, Math.ceil(items.length / safeSize));

  useEffect(() => {
    setPageState((current) => Math.min(Math.max(1, current), pageCount));
  }, [pageCount]);

  const pageItems = useMemo(() => {
    if (showAll) return [...items];
    const start = (Math.min(page, pageCount) - 1) * safeSize;
    return items.slice(start, start + safeSize);
  }, [items, page, pageCount, safeSize, showAll]);

  return {
    page: Math.min(page, pageCount),
    pageCount,
    pageItems,
    total: items.length,
    showAll,
    setPage: (next) => setPageState(Math.min(Math.max(1, next), pageCount)),
    toggleShowAll: () => {
      setShowAll((current) => !current);
      setPageState(1);
    },
    reset: () => setPageState(1),
  };
}

export interface PaginationBarProps {
  page: number;
  pageCount: number;
  total: number;
  pageSize: number;
  showAll: boolean;
  unit?: string;
  className?: string;
  onPageChange: (page: number) => void;
  onToggleShowAll: () => void;
}

export function PaginationBar({
  page,
  pageCount,
  total,
  pageSize,
  showAll,
  unit = '条',
  className,
  onPageChange,
  onToggleShowAll,
}: PaginationBarProps) {
  if (total <= pageSize && !showAll) return null;

  return (
    <nav
      aria-label="列表分页"
      data-testid="pagination-bar"
      className={cn(
        'flex flex-wrap items-center justify-between gap-2 border-t border-tactical-divider pt-3 text-xs text-tactical-muted',
        className,
      )}
    >
      <span className="tabular-nums">
        共 {total} {unit}
        {showAll ? '（已显示全部）' : ` · 每页 ${pageSize} ${unit}`}
      </span>
      <div className="flex items-center gap-2">
        {!showAll && pageCount > 1 ? (
          <>
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => onPageChange(page - 1)}
              className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-tactical-border tac-control-surface px-2.5 py-1 font-bold text-tactical-ink transition-colors hover:border-tactical-border-strong disabled:cursor-not-allowed disabled:opacity-40"
            >
              <ChevronLeft size={14} aria-hidden="true" />
              上一页
            </button>
            <span className="min-w-[4.5rem] text-center font-mono tabular-nums text-tactical-ink">
              {page} / {pageCount}
            </span>
            <button
              type="button"
              disabled={page >= pageCount}
              onClick={() => onPageChange(page + 1)}
              className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-tactical-border tac-control-surface px-2.5 py-1 font-bold text-tactical-ink transition-colors hover:border-tactical-border-strong disabled:cursor-not-allowed disabled:opacity-40"
            >
              下一页
              <ChevronRight size={14} aria-hidden="true" />
            </button>
          </>
        ) : null}
        <button
          type="button"
          onClick={onToggleShowAll}
          className="inline-flex min-h-8 items-center rounded-lg border border-tactical-border px-2.5 py-1 font-bold text-tactical-accent transition-colors hover:border-tactical-border-strong hover:text-tactical-accent-hover"
        >
          {showAll ? '恢复分页' : '显示全部'}
        </button>
      </div>
    </nav>
  );
}
