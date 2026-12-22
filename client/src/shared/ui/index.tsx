import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import "./ui.css";
import { createHoldController, isPointerOutside, isPrimaryHoldPointer } from "./hold-controller";

export type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "danger";
};
export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "primary", className = "", type = "button", ...props }, ref,
) {
  return <button ref={ref} type={type} className={`ui-button ui-button--${variant} ${className}`} {...props} />;
});
export const Card = React.forwardRef<HTMLElement, React.HTMLAttributes<HTMLElement>>(function Card(
  { className = "", ...props }, ref,
) {
  return <section ref={ref} className={`ui-card min-w-0 max-w-full ${className}`} {...props} />;
});
export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(function Input(
  { className = "", ...props }, ref,
) {
  return <input ref={ref} className={`ui-input ${className}`} {...props} />;
});
export function Field({ label, hint, error, id, containerClassName = "", ...props }:
  React.InputHTMLAttributes<HTMLInputElement> & {
    id: string; label: string; hint?: string; error?: string; containerClassName?: string;
  }) {
  const description = [props["aria-describedby"], hint && `${id}-hint`, error && `${id}-error`]
    .filter(Boolean).join(" ") || undefined;
  return <div className={`ui-field ${containerClassName}`}>
    <label htmlFor={id}>{label}</label>
    <Input {...props} id={id} aria-invalid={error ? true : props["aria-invalid"]} aria-describedby={description} />
    {hint && <span id={`${id}-hint`} className="ui-hint">{hint}</span>}
    <span id={`${id}-error`} className="ui-error" aria-live="polite">{error}</span>
  </div>;
}
export function Badge({ tone = "neutral", className = "", ...props }:
  React.HTMLAttributes<HTMLSpanElement> & { tone?: "neutral" | "success" | "warning" | "danger" }) {
  return <span className={`ui-badge ui-badge--${tone} ${className}`} {...props} />;
}
export function IconSwap({ active, idle, activeIcon, className = "" }: {
  active: boolean; idle: React.ReactNode; activeIcon: React.ReactNode; className?: string;
}) {
  return <span className={`ui-icon-swap ${className}`} aria-hidden="true">
    <span className="ui-icon-swap__item" data-visible={!active}>{idle}</span>
    <span className="ui-icon-swap__item" data-visible={active}>{activeIcon}</span>
  </span>;
}
export function Dialog({ open, onOpenChange, title, description, children, actions, cancelLabel = "取消", className = "",
  initialFocusCancel = false }:
  { open: boolean; onOpenChange: (open: boolean) => void; title: string; description: string;
    children?: React.ReactNode; actions?: React.ReactNode; cancelLabel?: string; className?: string;
    /** Dangerous dialogs open with focus on the cancel button instead of the first action. */
    initialFocusCancel?: boolean }) {
  const cancelButton = React.useRef<HTMLButtonElement>(null);
  return <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="ui-dialog-overlay" />
      <DialogPrimitive.Content className={`ui-dialog ${className}`}
        onOpenAutoFocus={initialFocusCancel ? event => {
          event.preventDefault();
          cancelButton.current?.focus();
        } : undefined}>
        <DialogPrimitive.Title className="ui-dialog-title">{title}</DialogPrimitive.Title>
        <DialogPrimitive.Description className="ui-dialog-description">{description}</DialogPrimitive.Description>
        {children}
        <div className="ui-dialog-actions">
          {actions}
          <DialogPrimitive.Close asChild><Button ref={cancelButton} variant="secondary">{cancelLabel}</Button></DialogPrimitive.Close>
        </div>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  </DialogPrimitive.Root>;
}

/**
 * A normal confirmation alternative must also be offered by the calling page.
 *
 * Holding for the full `duration` fires `onComplete` directly (judged by the
 * monotonic clock; the progress bar is visual only). Release, drag-out,
 * pointercancel, lost capture, blur, tab/app background, dialog close, `disabled`
 * and a `resetKey` change all cancel without completing, and nothing resumes.
 * After a completed hold the instance stays locked until `resetKey` changes or
 * the component remounts; a retry flow that keeps the same instance must change
 * `resetKey`, remount, or provide a separate retry control.
 * Holding for 3 s is the only confirmation path; no single-tap bypass exists
 * (known TalkBack/switch-control limitation, by product decision).
 */
export function HoldButton({ onComplete, duration = 1200, children, disabled = false, variant = "primary", className = "",
  resetKey, announceCountdown }: {
  onComplete: () => void; duration?: number; children: React.ReactNode; disabled?: boolean;
  variant?: ButtonProps["variant"]; className?: string;
  /** Changing this value (e.g. a new run session) cancels an in-progress hold. */
  resetKey?: unknown;
  /** Whole-second countdown announcements; defaults on for holds of 3 s or longer. */
  announceCountdown?: boolean }) {
  const instructionId = React.useId();
  const countdownId = React.useId();
  const callback = React.useRef(onComplete);
  const pointer = React.useRef<number | null>(null);
  const [holding, setHolding] = React.useState(false);
  const [countdown, setCountdown] = React.useState<number | null>(null);
  const controller = React.useRef<ReturnType<typeof createHoldController> | null>(null);
  const countdownEnabled = announceCountdown ?? duration >= 3000;
  const announce = React.useRef(countdownEnabled);
  announce.current = countdownEnabled;
  callback.current = onComplete;
  if (controller.current === null) {
    controller.current = createHoldController((value) => {
      setHolding(value);
      if (!value) setCountdown(null);
    }, () => {
      pointer.current = null;
      callback.current();
    }, {
      onCountdown: (seconds) => { if (announce.current) setCountdown(seconds); },
    });
  }
  const hold = controller.current;
  const cancel = React.useCallback(() => {
    pointer.current = null;
    hold.cancel();
  }, [hold]);
  const previousResetKey = React.useRef(resetKey);
  React.useEffect(() => () => { pointer.current = null; hold.cancel(false); }, [hold]);
  React.useEffect(() => { if (disabled) cancel(); }, [disabled, cancel]);
  React.useEffect(() => {
    if (previousResetKey.current !== resetKey) {
      previousResetKey.current = resetKey;
      cancel();
      // A new session/reset target is a fresh gesture surface, so a completed lock is released.
      hold.unlock();
    }
  }, [resetKey, cancel, hold]);
  React.useEffect(() => {
    const cancelWhenHidden = () => { if (document.hidden) cancel(); };
    const cancelOnSecondaryPointer = (event: PointerEvent) => { if (!event.isPrimary) cancel(); };
    document.addEventListener("visibilitychange", cancelWhenHidden);
    window.addEventListener("blur", cancel);
    window.addEventListener("pointerdown", cancelOnSecondaryPointer, true);
    return () => {
      document.removeEventListener("visibilitychange", cancelWhenHidden);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("pointerdown", cancelOnSecondaryPointer, true);
    };
  }, [cancel]);
  const start = () => { if (!disabled) hold.start(duration); };
  const releasePointer = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (pointer.current !== null && pointer.current === event.pointerId) cancel();
  };
  return <Button variant={variant} className={`ui-hold ${className}`} disabled={disabled}
    aria-describedby={instructionId}
    onContextMenu={event => event.preventDefault()}
    onClick={event => { event.preventDefault(); event.stopPropagation(); }}
    onPointerDown={event => {
      if (!isPrimaryHoldPointer(event)) { cancel(); return; }
      if (hold.isHolding() || hold.isLocked()) return;
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch { return; }
      pointer.current = event.pointerId;
      start();
    }}
    onPointerMove={event => {
      if (pointer.current !== event.pointerId) return;
      if (isPointerOutside(event, event.currentTarget.getBoundingClientRect())) cancel();
    }}
    onPointerUp={releasePointer}
    onPointerCancel={releasePointer} onLostPointerCapture={releasePointer}
    onKeyDown={event => {
      if (event.key === "Escape") { cancel(); return; }
      if (!event.repeat && (event.key === " " || event.key === "Enter")) {
        event.preventDefault();
        if (hold.isHolding() || hold.isLocked()) return;
        start();
      }
    }}
    onKeyUp={event => { if (event.key === " " || event.key === "Enter") cancel(); }}
    onBlur={cancel}>
    <span className="ui-hold-progress" aria-hidden="true" data-holding={holding}
      style={{ transitionDuration: holding ? `${Math.max(0, duration)}ms` : "0ms" }} />
    <span className="ui-hold-label">{children}</span>
    <span id={instructionId} className="ui-sr-only">
      {countdownEnabled ? `按住 ${Math.round(duration / 1000)} 秒以确认，松开或移出取消` : "按住以确认，松开或移出取消"}
    </span>
    <span id={countdownId} className="ui-sr-only" aria-live="assertive" aria-atomic="true">{countdown ?? ""}</span>
  </Button>;
}
