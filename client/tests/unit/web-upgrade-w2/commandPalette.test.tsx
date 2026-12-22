// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CommandPalette,
  buildEventCommandItems,
  filterCommandItems,
  type CommandPaletteItem,
} from '../../../src/web/ui';

const ITEMS: CommandPaletteItem[] = [
  { id: 'a', label: '校园春季赛', hint: '#1 · 已发布', group: '赛事', keywords: ['PUBLISHED'] },
  { id: 'b', label: '夜间积分赛', hint: '#2 · 草稿', group: '赛事', keywords: ['NIGHT'] },
  { id: 'c', label: '历史赛事', group: '快捷指令', to: '/history' },
];

describe('command palette pure helpers', () => {
  it('matches multiple tokens case-insensitively and respects limit', () => {
    expect(filterCommandItems(ITEMS, '').map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(filterCommandItems(ITEMS, '夜间').map((item) => item.id)).toEqual(['b']);
    expect(filterCommandItems(ITEMS, 'NIGHT 草稿').map((item) => item.id)).toEqual(['b']);
    expect(filterCommandItems(ITEMS, '不存在')).toEqual([]);
    expect(filterCommandItems(ITEMS, '', 2).map((item) => item.id)).toEqual(['a', 'b']);
  });

  it('builds searchable event items with status hints and route overrides', () => {
    const items = buildEventCommandItems(
      [
        { id: 7, name: '校园赛', status: 'PUBLISHED', format_tag: 'MICRO' },
        { id: 8, name: '历史赛', status: 'ENDED' },
      ],
      (event) => (event.status === 'ENDED' ? `/history/${event.id}` : `/events/${event.id}`),
    );
    expect(items[0]).toMatchObject({
      id: 'event-7',
      label: '校园赛',
      hint: '#7 · 已发布',
      to: '/events/7',
      group: '赛事',
    });
    expect(items[1].to).toBe('/history/8');
    expect(filterCommandItems(items, 'micro')).toHaveLength(1);
  });
});

let container: HTMLDivElement;
let root: Root;

function flushMicrotasks(): Promise<void> {
  let chain = Promise.resolve();
  for (let index = 0; index < 8; index += 1) chain = chain.then(() => undefined);
  return chain;
}

function pressKey(target: EventTarget, init: KeyboardEventInit): void {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
  });
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      onchange: null,
      dispatchEvent: vi.fn(),
    })),
  );
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('CommandPalette interaction', () => {
  it('opens with Ctrl+K, lazily loads search items once and navigates on Enter', async () => {
    const onNavigate = vi.fn();
    const loader = vi.fn(async () => [
      { id: 'event-7', label: '校园春季赛', hint: '#7 · 已发布', group: '赛事', to: '/events/7' },
    ]);
    act(() => {
      root.render(<CommandPalette onNavigate={onNavigate} loadSearchItems={loader} />);
    });
    expect(loader).not.toHaveBeenCalled();

    pressKey(window, { key: 'k', ctrlKey: true });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(loader).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('战术命令面板');
    expect(document.body.textContent).toContain('校园春季赛');

    const input = document.querySelector('input[role="combobox"]') as HTMLInputElement | null;
    expect(input).not.toBeNull();
    setInputValue(input as HTMLInputElement, '春季');
    pressKey(input as HTMLInputElement, { key: 'Enter' });
    expect(onNavigate).toHaveBeenCalledWith('/events/7');

    // 再次打开面板不会重复加载索引
    pressKey(window, { key: 'k', metaKey: true });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(loader).toHaveBeenCalledTimes(1);
  });
});
