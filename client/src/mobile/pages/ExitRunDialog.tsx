import { AlertTriangle, ShieldAlert } from 'lucide-react';
import { Dialog, HoldButton } from '../../shared/ui';
import type { ExitConfirmCopy } from './exitFlow';

export interface ExitRunDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  copy: ExitConfirmCopy;
  busy: boolean;
  resetKey: number;
  onConfirm: () => void;
}

/**
 * Two-tier exit confirmation dialog (design §4.2/§4.3):
 * regular uses a neutral dialog, strong warning shows the red-frame warning,
 * and the final confirmation always requires a 3-second hold.
 */
export function ExitRunDialog({
  open,
  onOpenChange,
  copy,
  busy,
  resetKey,
  onConfirm,
}: ExitRunDialogProps) {
  const strong = copy.level === 'strong';
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
      title={copy.title}
      description={copy.description}
      className={strong ? 'border-4 border-mobile-danger' : ''}
      initialFocusCancel
      cancelLabel={strong ? '留在此页' : '取消'}
      actions={
        <HoldButton
          variant={strong ? 'danger' : 'primary'}
          duration={3000}
          disabled={busy}
          resetKey={resetKey}
          onComplete={onConfirm}
        >
          {busy ? '正在清理本机…' : `${copy.confirmLabel}（长按 3 秒）`}
        </HoldButton>
      }
    >
      <div className="grid gap-3 text-base leading-6">
        {strong && copy.warning ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border-2 border-mobile-danger bg-mobile-danger-surface p-3 text-mobile-danger-ink"
          >
            <ShieldAlert size={20} className="mt-0.5 shrink-0" aria-hidden="true" />
            <p className="font-bold">{copy.warning}</p>
          </div>
        ) : null}
        {copy.offlineNotice ? (
          <p className="flex items-start gap-2 rounded-lg bg-mobile-warning-surface p-3 text-mobile-warning">
            <AlertTriangle size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>{copy.offlineNotice}</span>
          </p>
        ) : null}
        <p className="text-mobile-muted">{copy.aftermath}</p>
        <p className="text-sm text-mobile-muted">{copy.privacy}</p>
      </div>
    </Dialog>
  );
}
