// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TacticalSelect } from '../../../src/web/ui';

const OPTIONS = [
  { value: 'A', label: '选项 A' },
  { value: 'B', label: '选项 B' },
  { value: 'C', label: '选项 C', disabled: true },
];

function Harness({ onChangeSpy }: { onChangeSpy: (value: string) => void }) {
  const [value, setValue] = useState('B');
  return (
    <div>
      <button type="button" data-testid="outside">
        外部
      </button>
      <TacticalSelect
        data-testid="tac-select"
        aria-label="测试选择"
        value={value}
        options={OPTIONS}
        onChange={(next) => {
          setValue(next);
          onChangeSpy(next);
        }}
      />
    </div>
  );
}

describe('TacticalSelect', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  function trigger(): HTMLButtonElement {
    return container.querySelector('[data-testid="tac-select"]') as HTMLButtonElement;
  }

  function listbox(): HTMLElement {
    return document.querySelector('[role="listbox"]') as HTMLElement;
  }

  it('exposes listbox trigger attributes, options and selected state', () => {
    act(() => {
      root.render(<Harness onChangeSpy={vi.fn()} />);
    });
    const button = trigger();
    expect(button.getAttribute('aria-haspopup')).toBe('listbox');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.textContent).toContain('选项 B');
    expect(listbox().hidden).toBe(true);
    const options = document.querySelectorAll('[role="option"]');
    expect(options).toHaveLength(3);
    expect(options[1].getAttribute('aria-selected')).toBe('true');
    expect(options[2].getAttribute('aria-disabled')).toBe('true');
  });

  it('opens on click, selects an option and closes', () => {
    const onChangeSpy = vi.fn();
    act(() => {
      root.render(<Harness onChangeSpy={onChangeSpy} />);
    });
    act(() => {
      trigger().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(listbox().hidden).toBe(false);

    act(() => {
      (document.querySelectorAll('[role="option"]')[0] as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    expect(onChangeSpy).toHaveBeenCalledWith('A');
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    expect(trigger().textContent).toContain('选项 A');
  });

  it('supports keyboard open, navigation skipping disabled options, Enter and Escape', () => {
    const onChangeSpy = vi.fn();
    act(() => {
      root.render(<Harness onChangeSpy={onChangeSpy} />);
    });
    act(() => {
      trigger().focus();
      trigger().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(trigger().getAttribute('aria-activedescendant')).toBeTruthy();

    act(() => {
      trigger().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    act(() => {
      trigger().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onChangeSpy).toHaveBeenCalledWith('A');

    act(() => {
      trigger().dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    });
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    act(() => {
      trigger().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    expect(listbox().hidden).toBe(true);
  });

  it('closes on outside mousedown and ignores disabled options', () => {
    const onChangeSpy = vi.fn();
    act(() => {
      root.render(<Harness onChangeSpy={onChangeSpy} />);
    });
    act(() => {
      trigger().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    act(() => {
      (document.querySelectorAll('[role="option"]')[2] as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    expect(onChangeSpy).not.toHaveBeenCalled();
    expect(trigger().getAttribute('aria-expanded')).toBe('true');

    act(() => {
      container
        .querySelector('[data-testid="outside"]')
        ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
  });

  it('portals listbox into nearest .web-tactical ancestor when body lacks it', () => {
    expect(document.body.classList.contains('web-tactical')).toBe(false);
    act(() => {
      root.render(
        <div className="web-tactical" data-testid="tactical-scope">
          <Harness onChangeSpy={vi.fn()} />
        </div>,
      );
    });
    const scope = container.querySelector('[data-testid="tactical-scope"]') as HTMLElement;
    const menu = listbox();
    expect(scope.contains(menu)).toBe(true);
    expect(menu.parentElement).toBe(scope);
  });
});
