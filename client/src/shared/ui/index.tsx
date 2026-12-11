import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import "./ui.css";

export type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" | "danger" };
export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(function Button({ variant = "primary", className = "", type = "button", ...props }, ref) {
  return <button ref={ref} type={type} className={`ui-button ui-button--${variant} ${className}`} {...props} />;
});
export const Card = React.forwardRef<HTMLElement, React.HTMLAttributes<HTMLElement>>(function Card({ className = "", ...props }, ref) {
  return <section ref={ref} className={`ui-card ${className}`} {...props} />;
});
export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(function Input({ className = "", ...props }, ref) {
  return <input ref={ref} className={`ui-input ${className}`} {...props} />;
});
export function Field({ label, hint, error, id, ...props }: React.InputHTMLAttributes<HTMLInputElement> & { id: string; label: string; hint?: string; error?: string }) {
  const description = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ") || undefined;
  return <div className="ui-field"><label htmlFor={id}>{label}</label><Input {...props} id={id} aria-invalid={error ? true : undefined} aria-describedby={description} />{hint && <span id={`${id}-hint`} className="ui-hint">{hint}</span>}{error && <span id={`${id}-error`} className="ui-error">{error}</span>}</div>;
}
export function Badge({ tone = "neutral", children }: { tone?: "neutral" | "success" | "warning" | "danger"; children: React.ReactNode }) {
  return <span className={`ui-badge ui-badge--${tone}`}>{children}</span>;
}
export function Dialog({ open, onOpenChange, title, description, children }: { open: boolean; onOpenChange: (open: boolean) => void; title: string; description: string; children: React.ReactNode }) {
  return <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}><DialogPrimitive.Portal><DialogPrimitive.Overlay className="ui-dialog-overlay"/><DialogPrimitive.Content className="ui-dialog"><DialogPrimitive.Title className="ui-dialog-title">{title}</DialogPrimitive.Title><DialogPrimitive.Description className="ui-dialog-description">{description}</DialogPrimitive.Description>{children}<DialogPrimitive.Close asChild><Button variant="secondary">取消</Button></DialogPrimitive.Close></DialogPrimitive.Content></DialogPrimitive.Portal></DialogPrimitive.Root>;
}
/** Hold for deliberate actions. A normal confirmation button should also be offered where holding is inaccessible. */
export function HoldButton({ onComplete, duration = 1200, children, disabled = false }: { onComplete: () => void; duration?: number; children: React.ReactNode; disabled?: boolean }) {
  const instructionId = React.useId();
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const [holding, setHolding] = React.useState(false);
  const cancel = React.useCallback(() => { if (timer.current) clearTimeout(timer.current); timer.current = null; setHolding(false); }, []);
  React.useEffect(() => cancel, [cancel]);
  React.useEffect(() => { if (disabled) cancel(); }, [disabled, cancel]);
  const start = () => { if (disabled || timer.current) return; setHolding(true); timer.current = setTimeout(() => { timer.current = null; setHolding(false); onComplete(); }, duration); };
  return <Button disabled={disabled} onPointerDown={e => { if (e.button === 0) { e.currentTarget.setPointerCapture(e.pointerId); start(); } }} onPointerUp={cancel} onPointerCancel={cancel} onLostPointerCapture={cancel} onKeyDown={e => { if (!e.repeat && (e.key === " " || e.key === "Enter")) { e.preventDefault(); start(); } }} onKeyUp={e => { if (e.key === " " || e.key === "Enter") cancel(); }} onBlur={cancel} aria-describedby={instructionId}>{children}<span className="ui-hold-state" aria-hidden="true">{holding ? " · 持续按住" : ""}</span><span id={instructionId} className="ui-sr-only">按住以确认，松开取消</span></Button>;
}
