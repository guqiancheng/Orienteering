import { useEffect, useState, useSyncExternalStore } from 'react';
import { BatteryWarning, Settings, X } from 'lucide-react';
import { Button } from '../../shared/ui';
import {
  createBatteryPromptController,
  type BatteryPromptControllerOptions,
} from './batteryOptimizationPrompt';

export const BATTERY_OPTIMIZATION_PROMPT_TEXT =
  '为避免锁屏录迹中断，请将本应用省电策略设为无限制';

export interface BatteryOptimizationNoticeProps {
  visible: boolean;
  onOpenSettings: () => void;
  onDismiss: () => void;
}

export function BatteryOptimizationNotice({
  visible,
  onOpenSettings,
  onDismiss,
}: BatteryOptimizationNoticeProps) {
  if (!visible) return null;
  return (
    <section
      role="status"
      aria-label="省电策略提示"
      className="rounded-xl border border-mobile-warning-border bg-mobile-warning-surface p-3 text-mobile-ink"
    >
      <div className="flex items-start gap-2">
        <BatteryWarning
          size={18}
          className="mt-0.5 shrink-0 text-mobile-warning"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold leading-5">{BATTERY_OPTIMIZATION_PROMPT_TEXT}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button className="h-9 px-3 text-sm" onClick={onOpenSettings}>
              <Settings size={16} aria-hidden="true" />
              去设置
            </Button>
            <Button variant="secondary" className="h-9 px-3 text-sm" onClick={onDismiss}>
              <X size={16} aria-hidden="true" />
              暂不提示
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}

export default function BatteryOptimizationCard(
  props: BatteryPromptControllerOptions = {},
) {
  const [controller] = useState(() => createBatteryPromptController(props));
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  useEffect(() => controller.start(), [controller]);
  return (
    <BatteryOptimizationNotice
      visible={snapshot.visible}
      onOpenSettings={() => {
        void controller.openSettings();
      }}
      onDismiss={() => controller.dismiss()}
    />
  );
}
