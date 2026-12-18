import { useState } from 'react';
import { LogOut } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { Button, Dialog } from '../../shared/ui';
import { MOBILE_ROUTES } from '../paths';
import { cleanupTrainingLocal } from '../training';

export interface TrainingExitButtonProps {
  disabled?: boolean;
  className?: string;
  label?: string;
  /** Freeze page work (timers/in-flight persistence) before cleanup starts. */
  beforeExit?: () => Promise<void> | void;
}

/**
 * Training exit keeps the same fail-closed cleanup semantics as formal runs:
 * local track files/state are only dropped after stopping the native service.
 */
export default function TrainingExitButton({
  disabled = false,
  className = 'w-full',
  label = '退出训练并清理本机',
  beforeExit,
}: TrainingExitButtonProps) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await beforeExit?.();
      await cleanupTrainingLocal();
      setOpen(false);
      navigate(MOBILE_ROUTES.HUB, { replace: true });
    } catch {
      setError('本机训练记录清理未完成，请重试。');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button
        variant="secondary"
        className={className}
        disabled={disabled || busy}
        onClick={() => {
          setError(null);
          setOpen(true);
        }}
      >
        <LogOut size={18} aria-hidden="true" />
        {label}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!busy) setOpen(next);
        }}
        title="退出当前训练"
        description="退出会停止轨迹服务并清理本机训练记录与未上传轨迹，且无法恢复。"
        cancelLabel="继续训练"
        initialFocusCancel
        actions={
          <Button variant="danger" onClick={() => void confirm()} disabled={busy}>
            {busy ? '正在清理本机…' : '确认退出并清理'}
          </Button>
        }
      >
        {error ? (
          <p role="alert" className="text-sm font-bold text-mobile-danger">
            {error}
          </p>
        ) : (
          <p className="text-sm leading-6 text-mobile-muted">
            已上传到服务器的成绩不受影响；未提交的成绩和轨迹将永久丢失。
          </p>
        )}
      </Dialog>
    </>
  );
}
