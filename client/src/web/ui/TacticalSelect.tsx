import { Check, ChevronDown } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { cn } from './cn';

export interface TacticalSelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface TacticalSelectProps {
  id?: string;
  value: string;
  options: readonly TacticalSelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  fullWidth?: boolean;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
  menuClassName?: string;
  title?: string;
  placeholder?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'data-testid'?: string;
}

const SIZE_CLASS: Record<NonNullable<TacticalSelectProps['size']>, string> = {
  sm: 'min-h-9 px-2.5 text-xs',
  md: 'min-h-10 px-3 text-sm',
  lg: 'min-h-12 px-3 text-base',
};

export function TacticalSelect({
  id,
  value,
  options,
  onChange,
  disabled = false,
  fullWidth = false,
  size = 'md',
  className,
  menuClassName,
  title,
  placeholder = '请选择',
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'data-testid': dataTestId,
}: TacticalSelectProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [portalTarget, setPortalTarget] = useState<Element | null>(null);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({});
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);
  const listboxId = useId();
  const optionId = (index: number) => `${listboxId}-option-${index}`;
  const selectedIndex = useMemo(
    () => options.findIndex((option) => option.value === value),
    [options, value],
  );
  const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined;

  const openMenu = useCallback(() => {
    if (disabled) return;
    setOpen(true);
    const firstEnabled = options.findIndex((option) => !option.disabled);
    setActiveIndex(selectedIndex >= 0 && !options[selectedIndex]?.disabled ? selectedIndex : firstEnabled);
  }, [disabled, options, selectedIndex]);

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    setActiveIndex(-1);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  useEffect(() => {
    setPortalTarget(rootRef.current?.closest('.web-tactical') ?? document.body);
  }, []);

  const updateMenuPosition = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    setMenuStyle({
      position: 'fixed',
      top: rect.bottom + 6,
      left: Math.max(8, Math.min(rect.left, window.innerWidth - 16)),
      minWidth: rect.width,
      maxWidth: Math.min(416, window.innerWidth - 16),
      maxHeight: Math.max(160, window.innerHeight - rect.bottom - 16),
    });
  }, []);

  useEffect(() => {
    if (!open) return;
    updateMenuPosition();
    const handleOutside = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node;
      if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
      setActiveIndex(-1);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('touchstart', handleOutside);
    window.addEventListener('resize', updateMenuPosition);
    window.addEventListener('scroll', updateMenuPosition, true);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
      window.removeEventListener('resize', updateMenuPosition);
      window.removeEventListener('scroll', updateMenuPosition, true);
    };
  }, [open, updateMenuPosition]);

  const moveActive = (step: 1 | -1) => {
    if (options.length === 0) return;
    let next = activeIndex;
    for (let i = 0; i < options.length; i += 1) {
      next = (next + step + options.length) % options.length;
      if (!options[next].disabled) {
        setActiveIndex(next);
        return;
      }
    }
  };

  const selectOption = (index: number) => {
    const option = options[index];
    if (!option || option.disabled) return;
    if (option.value !== value) onChange(option.value);
    closeMenu(true);
  };

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp':
        event.preventDefault();
        if (!open) openMenu();
        else moveActive(event.key === 'ArrowDown' ? 1 : -1);
        return;
      case 'Enter':
      case ' ':
        event.preventDefault();
        if (!open) openMenu();
        else if (activeIndex >= 0) selectOption(activeIndex);
        return;
      case 'Escape':
        if (!open) return;
        event.preventDefault();
        closeMenu();
        return;
      case 'Home': {
        if (!open) return;
        event.preventDefault();
        const first = options.findIndex((option) => !option.disabled);
        if (first >= 0) setActiveIndex(first);
        return;
      }
      case 'End': {
        if (!open) return;
        event.preventDefault();
        for (let index = options.length - 1; index >= 0; index -= 1) {
          if (!options[index].disabled) {
            setActiveIndex(index);
            break;
          }
        }
        return;
      }
      case 'Tab':
        if (open) {
          setOpen(false);
          setActiveIndex(-1);
        }
        return;
      default:
        return;
    }
  };

  const menu = (
    <ul
      ref={menuRef}
      id={listboxId}
      role="listbox"
      hidden={!open}
      aria-label={ariaLabel ?? title}
      style={portalTarget ? menuStyle : undefined}
      className={cn(
        'z-50 w-max overflow-y-auto rounded-xl border border-[color:var(--tactical-border)] bg-[var(--tactical-glass-strong)] p-[5px] shadow-[0_14px_32px_-10px_rgba(0,0,0,0.55)] backdrop-blur-[14px]',
        menuClassName,
      )}
    >
      {options.map((option, index) => {
        const isSelected = option.value === value;
        const isActive = index === activeIndex;
        return (
          <li
            key={option.value}
            id={optionId(index)}
            role="option"
            aria-selected={isSelected}
            aria-disabled={option.disabled || undefined}
            onMouseDown={(event) => event.preventDefault()}
            onMouseEnter={() => {
              if (!option.disabled) setActiveIndex(index);
            }}
            onClick={() => selectOption(index)}
            className={cn(
              'flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-[7px] text-left text-[13px] font-medium text-tactical-ink transition-colors duration-150',
              (isActive || isSelected) && 'bg-[var(--tactical-accent-soft)]',
              isSelected && 'font-bold text-tactical-accent',
              option.disabled && 'cursor-not-allowed opacity-45',
            )}
          >
            <span className="truncate">{option.label}</span>
            <Check
              size={14}
              aria-hidden="true"
              className={cn('shrink-0', isSelected ? 'opacity-100' : 'opacity-0')}
            />
          </li>
        );
      })}
    </ul>
  );

  return (
    <div ref={rootRef} className={cn('relative', fullWidth ? 'block w-full' : 'inline-block')}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={open && activeIndex >= 0 ? optionId(activeIndex) : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        title={title}
        data-testid={dataTestId}
        disabled={disabled}
        onClick={() => {
          if (open) closeMenu();
          else openMenu();
        }}
        onKeyDown={handleTriggerKeyDown}
        className={cn(
          'inline-flex w-full items-center justify-between gap-2.5 rounded-[10px] border border-[color:var(--tactical-border)] bg-[var(--tactical-control-bg)] text-left font-semibold text-tactical-ink transition-[border-color,box-shadow] duration-150 hover:border-[color:var(--tactical-accent)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus disabled:cursor-not-allowed disabled:opacity-50',
          SIZE_CLASS[size],
          open &&
            'border-[color:var(--tactical-accent)] shadow-[0_0_0_3px_var(--tactical-accent-soft)]',
          className,
        )}
      >
        <span className="truncate">{selected ? selected.label : placeholder}</span>
        <ChevronDown
          size={14}
          aria-hidden="true"
          className={cn(
            'shrink-0 text-tactical-muted transition-transform duration-150',
            open && 'rotate-180',
          )}
        />
      </button>
      {portalTarget ? createPortal(menu, portalTarget) : menu}
    </div>
  );
}
