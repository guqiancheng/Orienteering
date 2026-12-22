import {
  Fragment,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { Command, CornerDownLeft, Search } from 'lucide-react';
import { Dialog } from '../../shared/ui';
import { WEB_ROUTES } from '../paths';
import { cn } from './cn';

export interface CommandPaletteItem {
  id: string;
  label: string;
  hint?: string;
  keywords?: readonly string[];
  group?: string;
  /** 选中后跳转的路由路径。 */
  to?: string;
}

export interface CommandSearchEvent {
  id: number;
  name: string;
  status: string;
  format_tag?: string | null;
}

export interface CommandPaletteProps {
  onNavigate: (path: string) => void;
  /** 懒加载搜索索引：面板首次打开时才调用一次。 */
  loadSearchItems: () => Promise<CommandPaletteItem[]>;
  shortcuts?: readonly CommandPaletteItem[];
  onAction?: (item: CommandPaletteItem) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export const DEFAULT_COMMAND_SHORTCUTS: readonly CommandPaletteItem[] = [
  {
    id: 'nav-events',
    label: '赛事列表',
    hint: '查看、克隆与恢复赛事',
    group: '快捷指令',
    keywords: ['events', 'list', 'saishi'],
    to: WEB_ROUTES.EVENTS,
  },
  {
    id: 'nav-event-new',
    label: '新建赛事',
    hint: '创建在线高德或图片底图赛事草稿',
    group: '快捷指令',
    keywords: ['new', 'create', 'xinjian'],
    to: WEB_ROUTES.EVENT_NEW,
  },
  {
    id: 'nav-history',
    label: '历史赛事',
    hint: '赛季编年史与已结束赛事榜单',
    group: '快捷指令',
    keywords: ['history', 'lishi'],
    to: WEB_ROUTES.HISTORY,
  },
  {
    id: 'nav-athletes',
    label: '队员管理',
    hint: '队员档案与历史成绩',
    group: '快捷指令',
    keywords: ['athletes', 'duiyuan'],
    to: WEB_ROUTES.ATHLETES,
  },
  {
    id: 'nav-map-studio',
    label: '制图台',
    hint: 'Web-OCAD 矢量制图工作台',
    group: '快捷指令',
    keywords: ['map', 'studio', 'zhitu'],
    to: WEB_ROUTES.MAP_STUDIO,
  },
];

const STATUS_HINTS: Record<string, string> = {
  DRAFT: '草稿',
  PUBLISHED: '已发布',
  ENDED: '已结束',
};

/** 将赛事列表转换为命令面板搜索项；ended 赛事可自定义跳转地址。 */
export function buildEventCommandItems(
  events: readonly CommandSearchEvent[],
  routeFor: (event: CommandSearchEvent) => string = (event) => `/events/${event.id}`,
): CommandPaletteItem[] {
  return events.map((event) => ({
    id: `event-${event.id}`,
    label: event.name,
    hint: `#${event.id} · ${STATUS_HINTS[event.status] ?? event.status}`,
    group: '赛事',
    keywords: [String(event.id), event.status, event.format_tag ?? 'STANDARD'],
    to: routeFor(event),
  }));
}

/** 多关键词包含匹配（不区分大小写）；空查询按原顺序截取前 limit 项。 */
export function filterCommandItems(
  items: readonly CommandPaletteItem[],
  query: string,
  limit = 12,
): CommandPaletteItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return items.slice(0, limit);
  const tokens = normalized.split(/\s+/).filter(Boolean);
  return items
    .filter((item) => {
      const haystack = [item.label, item.hint, item.group, ...(item.keywords ?? [])]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    })
    .slice(0, limit);
}

/**
 * 全局战术命令面板：Ctrl+K / ⌘+K 开关，打开时才懒加载搜索索引，
 * 支持搜索赛事与执行快捷页面跳转（↑↓ 选择、Enter 执行、Esc 关闭）。
 */
export function CommandPalette({
  onNavigate,
  loadSearchItems,
  shortcuts = DEFAULT_COMMAND_SHORTCUTS,
  onAction,
  open: controlledOpen,
  onOpenChange,
}: CommandPaletteProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : internalOpen;
  const [query, setQuery] = useState('');
  const [searchItems, setSearchItems] = useState<CommandPaletteItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const loadedRef = useRef(false);
  const requestIdRef = useRef(0);
  const listId = useId();
  const inputId = useId();

  const setOpen = (next: boolean) => {
    if (isControlled) onOpenChange?.(next);
    else setInternalOpen(next);
  };
  const openRef = useRef(open);
  openRef.current = open;
  const setOpenRef = useRef(setOpen);
  setOpenRef.current = setOpen;

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      if (event.key.toLowerCase() !== 'k') return;
      event.preventDefault();
      const next = !openRef.current;
      if (!next) setQuery('');
      setOpenRef.current(next);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  useEffect(() => {
    if (!open || loadedRef.current) return;
    loadedRef.current = true;
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    setLoading(true);
    setLoadError('');
    loadSearchItems()
      .then((items) => {
        if (requestId !== requestIdRef.current) return;
        setSearchItems(items);
      })
      .catch(() => {
        if (requestId !== requestIdRef.current) return;
        loadedRef.current = false;
        setLoadError('赛事搜索索引加载失败，请重新打开面板重试。');
      })
      .finally(() => {
        if (requestId === requestIdRef.current) setLoading(false);
      });
  }, [open, loadSearchItems]);

  const results = useMemo(() => {
    const trimmed = query.trim();
    const matchedShortcuts = filterCommandItems(shortcuts, query, 8).map((item) => ({
      ...item,
      group: item.group ?? '快捷指令',
    }));
    const matchedEvents = filterCommandItems(searchItems, query, trimmed ? 12 : 6).map((item) => ({
      ...item,
      group: item.group ?? '赛事',
    }));
    return [...matchedShortcuts, ...matchedEvents];
  }, [query, searchItems, shortcuts]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, open]);

  const activeItem = results.length > 0 ? results[Math.min(activeIndex, results.length - 1)] : undefined;

  const runItem = (item: CommandPaletteItem) => {
    setQuery('');
    setOpen(false);
    if (item.to) {
      onAction?.(item);
      onNavigate(item.to);
    } else {
      onAction?.(item);
    }
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (results.length > 0) setActiveIndex((index) => (index + 1) % results.length);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (results.length > 0) setActiveIndex((index) => (index - 1 + results.length) % results.length);
      return;
    }
    if (event.key === 'Enter') {
      if (!activeItem) return;
      event.preventDefault();
      runItem(activeItem);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setQuery('');
        setOpen(next);
      }}
      title="战术命令面板"
      description="输入关键词搜索赛事，或执行页面跳转快捷指令；按 Ctrl+K / ⌘+K 可随时开关。"
      cancelLabel="关闭"
      className="w-full max-w-xl"
    >
      <div className="grid gap-3" role="group" aria-label="战术命令面板">
        <div className="flex items-center gap-2 rounded-xl border border-tactical-border tac-control-surface px-3">
          <Search size={16} aria-hidden="true" className="shrink-0 text-tactical-muted" />
          <label htmlFor={inputId} className="sr-only">
            搜索赛事或快捷指令
          </label>
          <input
            id={inputId}
            type="text"
            role="combobox"
            aria-expanded={results.length > 0}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={
              activeItem ? `${listId}-option-${results.indexOf(activeItem)}` : undefined
            }
            placeholder="搜索赛事名称，或输入指令…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleInputKeyDown}
            autoFocus
            className="min-h-11 w-full min-w-0 bg-transparent text-sm font-semibold text-tactical-ink outline-none placeholder:text-tactical-muted"
          />
          <span className="hidden shrink-0 items-center gap-1 rounded-md border border-tactical-border px-1.5 py-0.5 font-mono text-[10px] text-tactical-muted sm:inline-flex">
            <Command size={10} aria-hidden="true" />K
          </span>
        </div>

        {loading ? (
          <p role="status" className="px-1 text-xs text-tactical-muted">
            正在加载赛事索引…
          </p>
        ) : null}
        {loadError ? (
          <p role="alert" className="px-1 text-xs font-bold text-tactical-danger">
            {loadError}
          </p>
        ) : null}

        <ul
          id={listId}
          role="listbox"
          aria-label="指令与赛事搜索结果"
          className="grid max-h-[46vh] gap-1 overflow-y-auto rounded-xl border border-tactical-border tac-glass-nested p-1.5"
        >
          {results.length === 0 ? (
            <li role="presentation" className="px-2 py-4 text-sm leading-6 text-tactical-muted">
              {query.trim() ? '未找到匹配的赛事或指令。' : '暂无可用指令。'}
            </li>
          ) : (
            results.map((item, index) => {
              const showGroup = index === 0 || results[index - 1].group !== item.group;
              const active = item === activeItem;
              return (
                <Fragment key={item.id}>
                  {showGroup ? (
                    <li
                      role="presentation"
                      className="px-2 pt-2 pb-1 text-[11px] font-bold tracking-wider text-tactical-muted"
                    >
                      {item.group}
                    </li>
                  ) : null}
                  <li
                    id={`${listId}-option-${index}`}
                    role="option"
                    aria-selected={active}
                    onMouseEnter={() => setActiveIndex(index)}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => runItem(item)}
                    className={cn(
                      'flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors',
                      active
                        ? 'bg-[var(--tactical-accent-soft)] text-tactical-accent'
                        : 'text-tactical-ink hover:bg-tactical-surface-2',
                    )}
                  >
                    <span className="min-w-0 grid">
                      <span className="truncate font-bold">{item.label}</span>
                      {item.hint ? (
                        <span className="truncate text-xs font-normal text-tactical-muted">
                          {item.hint}
                        </span>
                      ) : null}
                    </span>
                    {active ? (
                      <CornerDownLeft size={14} aria-hidden="true" className="shrink-0" />
                    ) : null}
                  </li>
                </Fragment>
              );
            })
          )}
        </ul>

        <p className="text-[11px] leading-5 text-tactical-muted">
          Ctrl+K / ⌘+K 开关面板 · ↑↓ 选择 · Enter 执行 · Esc 关闭
        </p>
      </div>
    </Dialog>
  );
}
