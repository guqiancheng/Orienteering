import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import "./ui.css";
import { createHoldController } from "./hold-controller";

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
  return <section ref={ref} className={`ui-card ${className}`} {...props} />;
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
export function Dialog({ open, onOpenChange, title, description, children, actions, cancelLabel = "取消", className = "" }:
  { open: boolean; onOpenChange: (open: boolean) => void; title: string; description: string;
    children?: React.ReactNode; actions?: React.ReactNode; cancelLabel?: string; className?: string }) {
  return <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="ui-dialog-overlay" />
      <DialogPrimitive.Content className={`ui-dialog ${className}`}>
        <DialogPrimitive.Title className="ui-dialog-title">{title}</DialogPrimitive.Title>
        <DialogPrimitive.Description className="ui-dialog-description">{description}</DialogPrimitive.Description>
        {children}
        <div className="ui-dialog-actions">
          {actions}
          <DialogPrimitive.Close asChild><Button variant="secondary">{cancelLabel}</Button></DialogPrimitive.Close>
        </div>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  </DialogPrimitive.Root>;
}

/** A normal confirmation alternative must also be offered by the calling page. */
export function HoldButton({ onComplete, duration = 1200, children, disabled = false, variant = "primary", className = "" }:
  { onComplete: () => void; duration?: number; children: React.ReactNode; disabled?: boolean;
    variant?: ButtonProps["variant"]; className?: string }) {
  const instructionId = React.useId();
  const callback = React.useRef(onComplete);
  const pointer = React.useRef<number | null>(null);
  const [holding, setHolding] = React.useState(false);
  const controller = React.useRef<ReturnType<typeof createHoldController> | null>(null);
  callback.current = onComplete;
  if (controller.current === null) {
    controller.current = createHoldController(setHolding, () => {
      pointer.current = null;
      callback.current();
    });
  }
  const hold = controller.current;
  const cancel = React.useCallback(() => {
    pointer.current = null;
    hold.cancel();
  }, [hold]);
  React.useEffect(() => () => { pointer.current = null; hold.cancel(false); }, [hold]);
  React.useEffect(() => { if (disabled) cancel(); }, [disabled, cancel]);
  const start = () => { if (!disabled) hold.start(duration); };
  return <Button variant={variant} className={`ui-hold ${className}`} disabled={disabled}
    aria-describedby={instructionId}
    onContextMenu={event => event.preventDefault()}
    onPointerDown={event => {
      if (event.button !== 0 || hold.isHolding()) return;
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch { return; }
      pointer.current = event.pointerId;
      start();
    }}
    onPointerMove={event => {
      if (pointer.current !== event.pointerId) return;
      const bounds = event.currentTarget.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right ||
          event.clientY < bounds.top || event.clientY > bounds.bottom) cancel();
    }}
    onPointerUp={event => { if (pointer.current === event.pointerId) cancel(); }}
    onPointerCancel={cancel} onLostPointerCapture={cancel}
    onKeyDown={event => {
      if (event.key === "Escape") { cancel(); return; }
      if (!event.repeat && (event.key === " " || event.key === "Enter")) {
        event.preventDefault(); start();
      }
    }}
    onKeyUp={event => { if (event.key === " " || event.key === "Enter") cancel(); }}
    onBlur={cancel}>
    <span className="ui-hold-progress" aria-hidden="true" data-holding={holding}
      style={{ transitionDuration: holding ? `${Math.max(0, duration)}ms` : "0ms" }} />
    <span className="ui-hold-label">{children}</span>
    <span id={instructionId} className="ui-sr-only">按住以确认，松开或移出取消</span>
  </Button>;
}
