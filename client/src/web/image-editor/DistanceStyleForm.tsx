import { useEffect, useRef, useState } from 'react';
import { Button, Input } from '../../shared/ui';
import type { DistanceStyle } from './imageModel';

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

type TextStyleDraft = Pick<
  DistanceStyle,
  'font_size_pt' | 'stroke_width_px' | 'color' | 'stroke_color' | 'backdrop'
>;

function isValidTextStyle(text: TextStyleDraft): boolean {
  return (
    Number.isFinite(text.font_size_pt) &&
    text.font_size_pt >= 6 &&
    text.font_size_pt <= 24 &&
    Number.isFinite(text.stroke_width_px) &&
    text.stroke_width_px >= 0 &&
    text.stroke_width_px <= 8 &&
    HEX_COLOR.test(text.color) &&
    HEX_COLOR.test(text.stroke_color)
  );
}

function sameTextStyle(left: TextStyleDraft, right: TextStyleDraft): boolean {
  return (
    left.font_size_pt === right.font_size_pt &&
    left.color === right.color &&
    left.stroke_color === right.stroke_color &&
    left.stroke_width_px === right.stroke_width_px &&
    left.backdrop === right.backdrop
  );
}

interface DistanceStyleFormProps {
  style: DistanceStyle;
  disabled?: boolean;
  /** Save only the five text-style fields. The caller merges `style.show_leg_table`. */
  onSaveTextStyle: (text: TextStyleDraft) => Promise<boolean>;
  /** Persist a single show_leg_table change. The caller merges the saved text style. */
  onSaveLegTable: (show: boolean) => Promise<boolean>;
}

function textDraftOf(style: DistanceStyle): TextStyleDraft {
  return {
    font_size_pt: style.font_size_pt,
    stroke_width_px: style.stroke_width_px,
    color: style.color,
    stroke_color: style.stroke_color,
    backdrop: style.backdrop,
  };
}

/**
 * Leg-distance label style of IMAGE-mode maps.  Two independent save paths
 * share one outer box: the upper block edits and saves the text style, the
 * lower block is the "player-map bottom leg table" toggle which auto-saves.
 * Each path builds its own full payload by pulling the sibling field from
 * `props.style` (the last committed state), so the two drafts never clobber
 * each other.
 */
export function DistanceStyleForm({
  style,
  disabled = false,
  onSaveTextStyle,
  onSaveLegTable,
}: DistanceStyleFormProps) {
  const { font_size_pt, stroke_width_px, color, stroke_color, backdrop } = style;

  const [textDraft, setTextDraft] = useState<TextStyleDraft>(() => textDraftOf(style));
  const [textSaving, setTextSaving] = useState(false);
  const [textError, setTextError] = useState('');

  const [legTableBusy, setLegTableBusy] = useState(false);
  const [legTableError, setLegTableError] = useState('');
  const [legTableSuccess, setLegTableSuccess] = useState(false);
  // Tracks whether the checkbox should visually revert on save failure.
  const [legTablePending, setLegTablePending] = useState<boolean | null>(null);
  // Last show_leg_table value this form saved itself, so the echo of its own
  // save is not mistaken for an external change.
  const legTableAckRef = useRef<boolean | null>(null);

  // Only the five saved text fields re-sync the draft: an auto-saved leg-table
  // toggle (which also refreshes `style`) must not wipe unsaved text edits.
  useEffect(() => {
    setTextDraft({ font_size_pt, stroke_width_px, color, stroke_color, backdrop });
    setTextError('');
  }, [font_size_pt, stroke_width_px, color, stroke_color, backdrop]);

  // show_leg_table changed elsewhere (another page / reload): drop the local
  // leg-table feedback. The echo of this form's own save is skipped.
  useEffect(() => {
    if (legTableAckRef.current !== null && legTableAckRef.current === style.show_leg_table) return;
    legTableAckRef.current = null;
    setLegTableError('');
    setLegTableSuccess(false);
    setLegTablePending(null);
  }, [style.show_leg_table]);

  const patchText = (values: Partial<TextStyleDraft>) => {
    setTextDraft((current) => ({ ...current, ...values }));
  };

  const fontValid =
    Number.isFinite(textDraft.font_size_pt) && textDraft.font_size_pt >= 6 && textDraft.font_size_pt <= 24;
  const strokeValid =
    Number.isFinite(textDraft.stroke_width_px) && textDraft.stroke_width_px >= 0 && textDraft.stroke_width_px <= 8;
  const textValid = isValidTextStyle(textDraft);
  const textDirty = !sameTextStyle(textDraft, textDraftOf(style));

  const saveText = async () => {
    if (!textValid || !textDirty) return;
    setTextSaving(true);
    setTextError('');
    const accepted = await onSaveTextStyle(textDraft);
    if (!accepted) setTextError('文字样式保存失败，请按提示修正后重试。');
    setTextSaving(false);
  };

  const handleLegTableChange = async (checked: boolean) => {
    // Optimistic update + rollback on failure.
    setLegTablePending(checked);
    setLegTableError('');
    setLegTableSuccess(false);
    setLegTableBusy(true);
    legTableAckRef.current = null;
    const accepted = await onSaveLegTable(checked);
    setLegTableBusy(false);
    if (accepted) {
      legTableAckRef.current = checked;
      setLegTableSuccess(true);
    } else {
      setLegTableError('底表设置保存失败，请稍后重试。');
    }
    setLegTablePending(null);
  };

  const legTableDisplayValue = legTablePending !== null ? legTablePending : style.show_leg_table;

  return (
    <section
      aria-labelledby="distance-style-title"
      className="grid min-w-0 gap-3 rounded-xl border border-tactical-border bg-tactical-glass p-4"
    >
      <div>
        <h4 id="distance-style-title" className="text-base font-bold text-tactical-ink">
          分段距离样式
        </h4>
        <p className="mt-1 text-xs leading-5 text-tactical-muted">
          控制地图上路线旁的分段距离数字，选手版与工作人员版共用。保存后画布预览立即更新。
        </p>
      </div>

      <fieldset className="grid gap-3 border-0 p-0">
        <legend className="text-sm font-bold text-tactical-ink">文字样式</legend>

        <div className="grid grid-cols-2 gap-3">
          <label className="grid gap-1 text-sm font-bold text-tactical-ink">
            字号（pt，6–24）
            <Input
              type="number"
              inputMode="decimal"
              min={6}
              max={24}
              step={0.5}
              value={String(textDraft.font_size_pt)}
              aria-invalid={fontValid ? undefined : true}
              disabled={disabled}
              onChange={(event) => patchText({ font_size_pt: Number(event.target.value) })}
            />
          </label>
          <label className="grid gap-1 text-sm font-bold text-tactical-ink">
            描边宽度（px，0–8）
            <Input
              type="number"
              inputMode="decimal"
              min={0}
              max={8}
              step={0.5}
              value={String(textDraft.stroke_width_px)}
              aria-invalid={strokeValid ? undefined : true}
              disabled={disabled}
              onChange={(event) => patchText({ stroke_width_px: Number(event.target.value) })}
            />
          </label>
          <label className="grid gap-1 text-sm font-bold text-tactical-ink">
            文字颜色
            <input
              type="color"
              value={textDraft.color}
              disabled={disabled}
              aria-label="分段距离文字颜色"
              className="h-12 w-full rounded-lg border border-tactical-border bg-tactical-surface-2 p-1"
              onChange={(event) => patchText({ color: event.target.value })}
            />
          </label>
          <label className="grid gap-1 text-sm font-bold text-tactical-ink">
            描边颜色
            <input
              type="color"
              value={textDraft.stroke_color}
              disabled={disabled}
              aria-label="分段距离描边颜色"
              className="h-12 w-full rounded-lg border border-tactical-border bg-tactical-surface-2 p-1"
              onChange={(event) => patchText({ stroke_color: event.target.value })}
            />
          </label>
          <label className="grid gap-1 text-sm font-bold text-tactical-ink">
            衬底
            <select
              value={textDraft.backdrop}
              disabled={disabled}
              className="min-h-12 w-full min-w-0 rounded-lg border border-tactical-border bg-tactical-surface-2 px-3 text-tactical-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
              onChange={(event) =>
                patchText({ backdrop: event.target.value === 'DARK' ? 'DARK' : 'LIGHT' })
              }
            >
              <option value="LIGHT">浅色衬底</option>
              <option value="DARK">深色衬底</option>
            </select>
          </label>
        </div>
      </fieldset>

      {textError ? (
        <p role="alert" className="text-sm font-bold text-tactical-danger">
          {textError}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        <Button
          disabled={disabled || textSaving || !textValid || !textDirty}
          onClick={() => void saveText()}
        >
          {textSaving ? '正在保存样式…' : '保存距离样式'}
        </Button>
        <span className="text-xs leading-5 text-tactical-muted">
          {textValid
            ? textDirty
              ? '有未保存的修改；保存后画布预览更新，需重新生成整套产物。'
              : '当前没有修改。'
            : '字号或描边宽度超出允许范围。'}
        </span>
      </div>

      <hr className="border-t border-tactical-border" aria-hidden="true" />

      <div className="grid gap-2 rounded-xl border border-tactical-border bg-tactical-surface-2 p-3">
        <label
          className={`flex items-start gap-2 text-sm font-bold text-tactical-ink ${
            disabled || legTableBusy ? 'pointer-events-none opacity-50' : 'cursor-pointer'
          }`}
        >
          <input
            type="checkbox"
            checked={legTableDisplayValue}
            disabled={disabled || legTableBusy}
            aria-busy={legTableBusy || undefined}
            className="mt-0.5 h-5 w-5 accent-[var(--tactical-accent,#d946ef)]"
            onChange={(event) => void handleLegTableChange(event.target.checked)}
          />
          <span>在选手版地图底部印出分段距离表</span>
        </label>
        <p className="text-xs leading-5 text-tactical-muted">
          在地图下方列出各段纸面距离（单位：厘米，例如「起点→1　5.3cm」）。
        </p>
        <p className="text-xs leading-5 text-tactical-muted">
          仅影响重新生成的选手版地图产物，不改变上方画布预览，也不修改已生成的旧产物；修改后立即保存，需重新生成整套产物。工作人员版固定印点标卡对照表，不显示此表。
        </p>
        {legTableBusy ? (
          <p className="text-xs font-bold text-tactical-green">正在保存底表设置…</p>
        ) : legTableSuccess ? (
          <p className="text-xs font-bold text-tactical-green">
            已保存底表设置；重新生成整套产物后生效。
          </p>
        ) : legTableError ? (
          <p role="alert" className="text-xs font-bold text-tactical-danger">
            {legTableError}
          </p>
        ) : null}
      </div>
    </section>
  );
}
