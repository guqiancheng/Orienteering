import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ImageUp, MapPin, QrCode, RefreshCw, ScanLine } from 'lucide-react';
import { Badge, Button, Card } from '../../shared/ui';
import { eventCoursePath, eventMapStudioPath } from '../routes';
import {
  clearImageDraftIntent,
  fetchEventBaseImage,
  uploadEventBaseImage,
  type AdminEventDetail,
  type RenderMode,
} from './adminApi';
import { buildSurveyQrPayload, isLoopbackHost } from './surveyQrPayload';
import { useAdminFailure } from './useAdminFailure';
import { formatTimestamp } from './view';

type RenderModeChoice = 'BASE_MAP' | 'FINISHED_MAP';

const RENDER_MODE_LABELS: Record<RenderModeChoice, string> = {
  BASE_MAP: '旧底图（系统绘制点圈）',
  FINISHED_MAP: '成品图（保留原图）',
};

const ACCEPTED_IMAGE_TYPES = ['image/jpeg', 'image/png'];

function isAcceptedImage(file: File): boolean {
  const type = file.type.toLowerCase();
  if (ACCEPTED_IMAGE_TYPES.includes(type)) return true;
  return /\.(jpe?g|png)$/i.test(file.name);
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Draft survey QR: the App only needs the event id and the server address. */
function SurveyQr({ value, label }: { value: string; label: string }) {
  const holder = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const container = holder.current;
    if (!container) return undefined;
    let cancelled = false;
    container.replaceChildren();
    const showFallback = () => {
      const fallback = document.createElement('p');
      fallback.className = 'text-sm font-bold text-tactical-danger';
      fallback.textContent = '二维码生成失败，请在 App 手输赛事 ID。';
      container.append(fallback);
    };
    // The QR writer is only needed for IMAGE drafts, so it loads on demand
    // instead of inflating the main web bundle.
    void import('@zxing/browser')
      .then(({ BrowserQRCodeSvgWriter }) => {
        if (cancelled) return;
        try {
          const svg = new BrowserQRCodeSvgWriter().write(value, 200, 200);
          svg.setAttribute('role', 'img');
          svg.setAttribute('aria-label', label);
          container.append(svg);
        } catch {
          showFallback();
        }
      })
      .catch(() => {
        if (!cancelled) showFallback();
      });
    return () => {
      cancelled = true;
      container.replaceChildren();
    };
  }, [label, value]);

  return <div ref={holder} className="w-fit rounded-lg bg-white p-3" />;
}

interface ImageMaterialsPanelProps {
  event: AdminEventDetail;
  isDraft: boolean;
  /** Render mode carried from the create page (`?render_mode=`). */
  initialRenderMode: RenderModeChoice;
  onChanged: () => void | Promise<void>;
}

/**
 * IMAGE-mode materials on the event detail page: upload or replace the base
 * picture, choose how it is printed, and hand the admin the draft survey
 * entry (event id + QR) the App scans before collecting points offline.
 */
export function ImageMaterialsPanel({
  event,
  isDraft,
  initialRenderMode,
  onChanged,
}: ImageMaterialsPanelProps) {
  const navigate = useNavigate();
  const reportFailure = useAdminFailure();
  const image = event.image_meta ?? null;
  const [renderMode, setRenderMode] = useState<RenderModeChoice>(initialRenderMode);
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const hostname = typeof window === 'undefined' ? '' : window.location.hostname;
  const surveyPayload = buildSurveyQrPayload(event.id, origin);
  const surveyAddressOmitted = isLoopbackHost(hostname);

  useEffect(() => {
    setRenderMode(image?.render_mode ?? initialRenderMode);
  }, [image?.render_mode, initialRenderMode]);

  useEffect(() => {
    // The upload already switched the event to IMAGE; drop any stale intent.
    if (event.map_mode === 'IMAGE') clearImageDraftIntent(event.id);
  }, [event.id, event.map_mode]);

  useEffect(() => {
    const sha = image?.sha256;
    if (!sha) {
      setPreviewUrl(null);
      setPreviewError('');
      return undefined;
    }
    let cancelled = false;
    let objectUrl: string | null = null;
    setPreviewError('');
    fetchEventBaseImage(event.id)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setPreviewUrl(objectUrl);
      })
      .catch((err: unknown) => {
        if (!cancelled) setPreviewError(reportFailure(err));
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [event.id, image?.sha256, reportFailure]);

  if (event.map_mode !== 'IMAGE' && !isDraft) return null;

  const upload = async () => {
    if (!pendingFile) return;
    if (!isAcceptedImage(pendingFile)) {
      setError('仅支持 JPG 或 PNG 图片；PDF 请先转成图片再上传。');
      return;
    }
    setBusy('upload');
    setError('');
    setNotice('');
    try {
      const mode: RenderMode = image ? image.render_mode : renderMode;
      await uploadEventBaseImage(event.id, pendingFile, mode);
      clearImageDraftIntent(event.id);
      setPendingFile(null);
      setNotice(image ? '底图已更换，请到图片编辑器复核全部圆心。' : '底图已上传，赛事已切换为图片制图。');
      await onChanged();
    } catch (err) {
      setError(reportFailure(err));
    } finally {
      setBusy('');
    }
  };

  const switchMode = async () => {
    if (!image) return;
    const target: RenderModeChoice = image.render_mode === 'FINISHED_MAP' ? 'BASE_MAP' : 'FINISHED_MAP';
    setBusy('mode');
    setError('');
    setNotice('');
    try {
      // Same bytes + new render mode: the backend bumps course_revision.
      const blob = await fetchEventBaseImage(event.id);
      const extension = blob.type === 'image/png' ? 'png' : 'jpg';
      const file = new File([blob], `event-${event.id}-base.${extension}`, {
        type: blob.type || 'image/jpeg',
      });
      await uploadEventBaseImage(event.id, file, target);
      setNotice(`出图方式已切换为${RENDER_MODE_LABELS[target]}，需重新出图。`);
      await onChanged();
    } catch (err) {
      setError(reportFailure(err));
    } finally {
      setBusy('');
    }
  };

  return (
    <Card className="grid gap-4" aria-labelledby="image-materials-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="image-materials-title" className="text-xl font-bold">
          图片制图素材
        </h2>
        <Badge tone={event.map_mode === 'IMAGE' ? 'success' : 'neutral'}>
          {event.map_mode === 'IMAGE' ? '图片制图' : '尚未启用图片制图'}
        </Badge>
      </div>

      <p className="rounded-lg border border-tactical-border bg-tactical-surface-2 px-4 py-3 text-sm leading-6 text-tactical-muted">
        图片制图不使用高德：上传 JPG/PNG 底图后，在图片编辑器里为每个点位标注圆心、载入手机采集集合并配置分段距离样式。
        {event.map_mode === 'ONLINE'
          ? ' 上传底图会把该草稿切换为图片制图模式，现有路线点位会保留坐标但需要重新标圆心。'
          : ''}
      </p>

      {error ? (
        <p role="alert" className="text-sm font-bold text-tactical-danger">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="text-sm font-bold text-tactical-green">
          {notice}
        </p>
      ) : null}

      {image ? (
        <div className="grid gap-4 md:grid-cols-[minmax(0,320px)_minmax(0,1fr)]">
          <div className="rounded-lg border border-tactical-border bg-tactical-surface-2 p-2">
            {previewUrl ? (
              <img
                src={previewUrl}
                alt={`赛事 ${event.name} 的图片底图预览`}
                className="max-h-64 w-full rounded object-contain"
              />
            ) : (
              <p className="p-4 text-sm leading-6 text-tactical-muted">
                {previewError ? `底图预览失败：${previewError}` : '正在加载底图预览…'}
              </p>
            )}
          </div>
          <dl className="grid content-start gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-tactical-muted">尺寸</dt>
              <dd className="tabular-nums">
                {image.width_px} × {image.height_px} px
              </dd>
            </div>
            <div>
              <dt className="text-tactical-muted">格式</dt>
              <dd>{image.mime_type === 'image/png' ? 'PNG' : 'JPG'}</dd>
            </div>
            <div>
              <dt className="text-tactical-muted">文件大小</dt>
              <dd className="tabular-nums">{formatBytes(image.size_bytes)}</dd>
            </div>
            <div>
              <dt className="text-tactical-muted">上传时间</dt>
              <dd>{formatTimestamp(image.uploaded_at)}</dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-tactical-muted">出图方式</dt>
              <dd>{RENDER_MODE_LABELS[image.render_mode]}</dd>
            </div>
            {isDraft ? (
              <div className="flex flex-wrap gap-2 sm:col-span-2">
                <Button onClick={() => navigate(eventCoursePath(event.id))}>
                  <MapPin size={18} aria-hidden="true" />
                  进入图片制图编辑器
                </Button>
                <Button variant="secondary" disabled={busy !== ''} onClick={() => void switchMode()}>
                  <RefreshCw size={18} aria-hidden="true" />
                  {busy === 'mode'
                    ? '正在切换…'
                    : `切换为${image.render_mode === 'FINISHED_MAP' ? '旧底图' : '成品图'}`}
                </Button>
              </div>
            ) : null}
          </dl>
        </div>
      ) : (
        <fieldset className="grid gap-2">
          <legend className="text-sm font-bold text-tactical-ink">图片出图方式</legend>
          <p className="text-xs leading-5 text-tactical-muted">
            先选择出图方式，再上传底图或打开 Web 制图工作台制作底图。
          </p>
          <div className="grid gap-2 sm:grid-cols-2">
            {(['BASE_MAP', 'FINISHED_MAP'] as const).map((mode) => (
              <label
                key={mode}
                className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 ${
                  renderMode === mode
                    ? 'border-tactical-accent bg-tactical-surface-2'
                    : 'border-[color:var(--ui-border)] bg-tactical-surface'
                }`}
              >
                <input
                  type="radio"
                  name="detail-render-mode"
                  value={mode}
                  checked={renderMode === mode}
                  disabled={!isDraft}
                  onChange={() => setRenderMode(mode)}
                  className="mt-1 h-4 w-4"
                />
                <span>
                  <span className="block text-sm font-bold text-tactical-ink">
                    {RENDER_MODE_LABELS[mode]}
                  </span>
                  <span className="block text-xs leading-5 text-tactical-muted">
                    {mode === 'BASE_MAP'
                      ? '由系统在图片上绘制点圈、点号与连线。'
                      : '保留原图绘制成果，只叠加分段距离字样与表格。'}
                  </span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      )}

      {isDraft && image ? (
        <div className="flex flex-wrap items-center gap-3">
          <label
            className={`inline-flex min-h-12 cursor-pointer items-center gap-2 rounded-lg border-2 border-[color:var(--ui-border)] bg-tactical-surface-2 px-4 font-bold text-tactical-ink hover:bg-tactical-surface focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-tactical-focus ${
              busy !== '' ? 'pointer-events-none opacity-50' : ''
            }`}
          >
            <ImageUp size={18} aria-hidden="true" />
            {pendingFile ? pendingFile.name : '选择新底图'}
            <input
              type="file"
              accept="image/jpeg,image/png"
              className="sr-only"
              disabled={busy !== ''}
              onChange={(inputEvent) => {
                const file = inputEvent.target.files?.[0];
                inputEvent.target.value = '';
                if (file) setPendingFile(file);
              }}
            />
          </label>
          <Button disabled={!pendingFile || busy !== ''} onClick={() => void upload()}>
            {busy === 'upload' ? '正在上传…' : '确认更换底图'}
          </Button>
          <span className="text-xs leading-5 text-tactical-muted">
            仅接收 JPG / PNG，服务端会校验真实格式、归一化方向并限制解码像素。
          </span>
        </div>
      ) : null}

      {isDraft && !image ? (
        <div className="grid gap-3 md:grid-cols-2">
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-tactical-border bg-tactical-surface-2 p-3">
            <label
              className={`inline-flex min-h-12 cursor-pointer items-center gap-2 rounded-lg border-2 border-[color:var(--ui-border)] bg-tactical-surface-2 px-4 font-bold text-tactical-ink hover:bg-tactical-surface focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-tactical-focus ${
                busy !== '' ? 'pointer-events-none opacity-50' : ''
              }`}
            >
              <ImageUp size={18} aria-hidden="true" />
              {pendingFile ? pendingFile.name : '选择 JPG/PNG 底图'}
              <input
                type="file"
                accept="image/jpeg,image/png"
                className="sr-only"
                disabled={busy !== ''}
                onChange={(inputEvent) => {
                  const file = inputEvent.target.files?.[0];
                  inputEvent.target.value = '';
                  if (file) setPendingFile(file);
                }}
              />
            </label>
            <Button disabled={!pendingFile || busy !== ''} onClick={() => void upload()}>
              {busy === 'upload' ? '正在上传…' : '上传并启用图片制图'}
            </Button>
            <span className="text-xs leading-5 text-tactical-muted">
              仅接收 JPG / PNG，服务端会校验真实格式、归一化方向并限制解码像素。
            </span>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-tactical-border bg-tactical-surface-2 p-3">
            <p className="text-sm leading-6 text-tactical-ink">
              或从零绘制赛场底图，按当前出图方式一键保存为该赛事底图，随后回到图片编辑器部署打卡点。
            </p>
            <Button
              variant="secondary"
              onClick={() => navigate(eventMapStudioPath(event.id, renderMode))}
            >
              打开 Web 制图工作台
            </Button>
          </div>
        </div>
      ) : null}

      {image && isDraft ? (
        <section
          aria-labelledby="draft-survey-title"
          className="grid gap-3 rounded-xl border border-tactical-border bg-tactical-surface-2 p-4 md:grid-cols-[auto_minmax(0,1fr)]"
        >
          <SurveyQr value={surveyPayload} label={`赛事 ${event.id} 的草稿采点二维码`} />
          <div className="grid content-start gap-2 text-sm leading-6">
            <h3 id="draft-survey-title" className="flex items-center gap-2 text-base font-bold">
              <QrCode size={18} aria-hidden="true" />
              草稿采点入口
            </h3>
            <p>
              现场管理员在 App「现场管理员登录」扫码，或手输数字赛事 ID{' '}
              <strong data-testid="survey-event-id" className="tabular-nums text-lg">
                {event.id}
              </strong>
              ，再输入本赛事的 App 管理员 PIN，即可进入离线采点。
            </p>
            {surveyAddressOmitted ? (
              <p
                role="status"
                className="rounded-lg border-2 border-tactical-amber bg-tactical-surface px-3 py-2 text-xs leading-5 text-tactical-amber"
              >
                当前网页通过本机回环地址打开，手机无法直接访问。二维码仅含赛事 ID，App
                沿用已配置的服务器地址：请确认 App 服务器地址指向本机局域网地址，或改用局域网 IP
                打开本页重新生成含地址的二维码；也可在 App 手输赛事 ID。
              </p>
            ) : null}
            <p className="text-xs leading-5 text-tactical-muted">
              {surveyAddressOmitted
                ? '二维码仅含赛事 ID，不含 PIN 与服务器地址。'
                : '二维码只含赛事 ID 与当前网页地址，不含 PIN。'}
              采集集合在 App 内保存，确认上传后才会出现在图片编辑器的载入列表中。
            </p>
            <p className="flex items-center gap-2 text-xs leading-5 text-tactical-muted">
              <ScanLine size={14} aria-hidden="true" />
              采点在草稿态进行；发布后不能再新增采集。
            </p>
          </div>
        </section>
      ) : null}
    </Card>
  );
}
