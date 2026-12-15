import { useEffect, useState } from 'react';
import { Button, Input } from '../../shared/ui';
import type { DistanceStyle } from './imageModel';

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

function isValidStyle(style: DistanceStyle): boolean {
  return (
    Number.isFinite(style.font_size_pt) &&
    style.font_size_pt >= 6 &&
    style.font_size_pt <= 24 &&
    Number.isFinite(style.stroke_width_px) &&
    style.stroke_width_px >= 0 &&
    style.stroke_width_px <= 8 &&
    HEX_COLOR.test(style.color) &&
    HEX_COLOR.test(style.stroke_color)
  );
}

function sameStyle(left: DistanceStyle, right: DistanceStyle): boolean {
  return (
    left.font_size_pt === right.font_size_pt &&
    left.color === right.color &&
    left.stroke_color === right.stroke_color &&
    left.stroke_width_px === right.stroke_width_px &&
    left.backdrop === right.backdrop &&
    left.show_leg_table === right.show_leg_table
  );
}

interface DistanceStyleFormProps {
  style: DistanceStyle;
  disabled?: boolean;
  /** Returns true when the backend accepted the style. */
  onSave: (style: DistanceStyle) => Promise<boolean>;
}

/**
 * Leg-distance label style of IMAGE-mode maps.  Every accepted change bumps
 * `course_revision` on the backend, so the form only submits real differences.
 */
export function DistanceStyleForm({ style, disabled = false, onSave }: DistanceStyleFormProps) {
  const [draft, setDraft] = useState<DistanceStyle>(style);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setDraft(style);
    setError('');
  }, [style]);

  const patch = (values: Partial<DistanceStyle>) => {
    setDraft((current) => ({ ...current, ...values }));
  };

  const fontValid =
    Number.isFinite(draft.font_size_pt) && draft.font_size_pt >= 6 && draft.font_size_pt <= 24;
  const strokeValid =
    Number.isFinite(draft.stroke_width_px) && draft.stroke_width_px >= 0 && draft.stroke_width_px <= 8;
  const valid = isValidStyle(draft);
  const dirty = !sameStyle(draft, style);

  const save = async () => {
    if (!valid || !dirty) return;
    setSaving(true);
    setError('');
    const accepted = await onSave(draft);
    if (!accepted) setError('样式保存失败，请按提示修正后重试。');
    setSaving(false);
  };

  return (
    <section
      aria-labelledby="distance-style-title"
      className="grid min-w-0 gap-3 rounded-lg border border-[#C9D4CB] p-4"
    >
      <div>
        <h4 id="distance-style-title" className="text-base font-bold text-[#172E2A]">
          分段距离样式
        </h4>
        <p className="mt-1 text-xs leading-5 text-[#465F59]">
          同时作用于选手版与工作人员版的路线分段字。保存后画布预览同步应用字号、文字颜色、描边颜色/宽度与衬底；「选手版底部分段表」开关仅影响生成产物，不改变画布预览；工作人员版固定印点标卡对照表，不显示选手版分段表。
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <label className="grid gap-1 text-sm font-bold text-[#172E2A]">
          字号（pt，6–24）
          <Input
            type="number"
            inputMode="decimal"
            min={6}
            max={24}
            step={0.5}
            value={String(draft.font_size_pt)}
            aria-invalid={fontValid ? undefined : true}
            disabled={disabled}
            onChange={(event) => patch({ font_size_pt: Number(event.target.value) })}
          />
        </label>
        <label className="grid gap-1 text-sm font-bold text-[#172E2A]">
          描边宽度（px，0–8）
          <Input
            type="number"
            inputMode="decimal"
            min={0}
            max={8}
            step={0.5}
            value={String(draft.stroke_width_px)}
            aria-invalid={strokeValid ? undefined : true}
            disabled={disabled}
            onChange={(event) => patch({ stroke_width_px: Number(event.target.value) })}
          />
        </label>
        <label className="grid gap-1 text-sm font-bold text-[#172E2A]">
          文字颜色
          <input
            type="color"
            value={draft.color}
            disabled={disabled}
            aria-label="分段距离文字颜色"
            className="h-12 w-full rounded-lg border border-[#9AAA9F] bg-white p-1"
            onChange={(event) => patch({ color: event.target.value })}
          />
        </label>
        <label className="grid gap-1 text-sm font-bold text-[#172E2A]">
          描边颜色
          <input
            type="color"
            value={draft.stroke_color}
            disabled={disabled}
            aria-label="分段距离描边颜色"
            className="h-12 w-full rounded-lg border border-[#9AAA9F] bg-white p-1"
            onChange={(event) => patch({ stroke_color: event.target.value })}
          />
        </label>
        <label className="grid gap-1 text-sm font-bold text-[#172E2A]">
          衬底
          <select
            value={draft.backdrop}
            disabled={disabled}
            className="min-h-12 w-full min-w-0 rounded-lg border border-[#9AAA9F] bg-white px-3 text-[#172E2A]"
            onChange={(event) =>
              patch({ backdrop: event.target.value === 'DARK' ? 'DARK' : 'LIGHT' })
            }
          >
            <option value="LIGHT">浅色衬底</option>
            <option value="DARK">深色衬底</option>
          </select>
        </label>
        <label className="flex items-center gap-3 self-end text-sm font-bold text-[#172E2A]">
          <input
            type="checkbox"
            checked={draft.show_leg_table}
            disabled={disabled}
            className="h-5 w-5"
            onChange={(event) => patch({ show_leg_table: event.target.checked })}
          />
          选手版底部分段表
        </label>
      </div>

      {error ? (
        <p role="alert" className="text-sm font-bold text-[#A22D25]">
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        <Button disabled={disabled || saving || !valid || !dirty} onClick={() => void save()}>
          {saving ? '正在保存样式…' : '保存距离样式'}
        </Button>
        <span className="text-xs leading-5 text-[#465F59]">
          {valid ? '保存后画布预览更新、路线版本递增，需重新生成整套产物。' : '字号或描边宽度超出允许范围。'}
        </span>
      </div>
    </section>
  );
}
