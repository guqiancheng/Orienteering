import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ImageUp, Library, MapPin, QrCode, RefreshCw, ScanLine } from 'lucide-react';
import { Badge, Button, Card, Dialog } from '../../shared/ui';
import { eventCoursePath } from '../paths';
import {
  clearImageDraftIntent,
  fetchEventBaseImage,
  fetchMapLibraryAssetImage,
  importEventBaseImageFromLibrary,
  listMapLibraryAssets,
  uploadEventBaseImage,
  type AdminEventDetail,
  type MapLibraryAsset,
  type RenderMode,
} from './adminApi';
import { buildSurveyQrPayload, isLoopbackHost } from './surveyQrPayload';
import { useAdminFailure } from './useAdminFailure';
import { formatTimestamp } from './view';

type RenderModeChoice = 'BASE_MAP' | 'FINISHED_MAP';
type LibraryFilter = 'ALL' | RenderModeChoice;

const RENDER_MODE_LABELS: Record<RenderModeChoice, string> = {
  BASE_MAP: 'A · 纯净底图',
  FINISHED_MAP: 'B · 成品图',
};

const LIBRARY_FILTERS: Array<{ value: LibraryFilter; label: string }> = [
  { value: 'ALL', label: '全部' },
  { value: 'BASE_MAP', label: '纯净底图' },
  { value: 'FINISHED_MAP', label: '成品图' },
];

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

/** Authenticated thumbnail of one online map library asset. */
function LibraryThumb({ assetId, alt }: { assetId: number; alt: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    setUrl(null);
    setFailed(false);
    fetchMapLibraryAssetImage(assetId)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [assetId]);

  if (url) {
    return (
      <img
        src={url}
        alt={alt}
        className="h-28 w-full rounded-lg border border-tactical-border object-cover"
      />
    );
  }
  return (
    <div className="grid h-28 w-full place-items-center rounded-lg border border-dashed border-tactical-border bg-tactical-surface-2 text-xs text-tactical-muted">
      {failed ? '预览不可用' : '正在加载预览…'}
    </div>
  );
}

interface ImageMaterialsPanelProps {
  event: AdminEventDetail;
  isDraft: boolean;
  /** Render mode carried from the create page (`?render_mode=`). */
  initialRenderMode: RenderModeChoice;
  onChanged: () => void | Promise<void>;
}

/**
 * IMAGE-mode materials on the event detail page: choose A clean base map or
 * B finished map, upload locally or import from the online map library, and
 * hand the admin the draft survey entry (event id + QR) the App scans before
 * collecting points offline.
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
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [libraryFilter, setLibraryFilter] = useState<LibraryFilter>('ALL');
  const [libraryItems, setLibraryItems] = useState<MapLibraryAsset[] | null>(null);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [libraryError, setLibraryError] = useState('');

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

  useEffect(() => {
    if (!libraryOpen) return undefined;
    let cancelled = false;
    setLibraryLoading(true);
    setLibraryError('');
    listMapLibraryAssets()
      .then((items) => {
        if (!cancelled) setLibraryItems(items);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLibraryItems(null);
          setLibraryError(reportFailure(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLibraryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [libraryOpen, reportFailure]);

  if (event.map_mode !== 'IMAGE') return null;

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
      setNotice(
        image
          ? '底图已更换，请到一体化布点编辑器复核全部点位圆心与坐标绑定。'
          : '底图已上传，赛事已切换为图片底图模式。',
      );
      await onChanged();
    } catch (err) {
      setError(reportFailure(err));
    } finally {
      setBusy('');
    }
  };

  const switchMode = async () => {
    if (!image) return;
    const target: RenderModeChoice =
      image.render_mode === 'FINISHED_MAP' ? 'BASE_MAP' : 'FINISHED_MAP';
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
      setRenderMode(target);
      setNotice(`出图方式已切换为${RENDER_MODE_LABELS[target]}，需重新出图。`);
      await onChanged();
    } catch (err) {
      setError(reportFailure(err));
    } finally {
      setBusy('');
    }
  };

  const importAsset = async (asset: MapLibraryAsset) => {
    setBusy(`import:${asset.id}`);
    setError('');
    setNotice('');
    try {
      const imported = await importEventBaseImageFromLibrary(event.id, asset.id);
      setRenderMode(imported.render_mode);
      clearImageDraftIntent(event.id);
      setLibraryOpen(false);
      setNotice(`已从线上底图库导入「${asset.name}」（${RENDER_MODE_LABELS[imported.render_mode]}）。`);
      await onChanged();
    } catch (err) {
      const message = reportFailure(err);
      setError(message);
      setLibraryError(message);
    } finally {
      setBusy('');
    }
  };

  const openLibrary = () => {
    setLibraryFilter('ALL');
    setLibraryItems(null);
    setLibraryError('');
    setLibraryOpen(true);
  };

  const filteredAssets =
    libraryItems?.filter((item) => libraryFilter === 'ALL' || item.render_mode === libraryFilter) ??
    [];

  return (
    <Card className="grid gap-4" aria-labelledby="image-materials-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 id="image-materials-title" className="text-xl font-bold">
            A 纯净底图 / B 成品图
          </h2>
          <p className="mt-1 text-sm leading-6 text-tactical-muted">
            选择 A 纯净底图 或 B 成品图，并从本地或线上底图库导入。
          </p>
        </div>
        <Badge tone="success">图片底图模式</Badge>
      </div>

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
              <dt className="text-tactical-muted">当前出图方式</dt>
              <dd className="font-bold">{RENDER_MODE_LABELS[image.render_mode]}</dd>
            </div>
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
              <dt className="text-tactical-muted">导入时间</dt>
              <dd>{formatTimestamp(image.uploaded_at)}</dd>
            </div>
            {isDraft ? (
              <div className="flex flex-wrap gap-2 sm:col-span-2">
                <Button onClick={() => navigate(eventCoursePath(event.id))}>
                  <MapPin size={18} aria-hidden="true" />
                  去画图布点 & 关联坐标
                </Button>
                <Button variant="secondary" disabled={busy !== ''} onClick={() => void switchMode()}>
                  <RefreshCw size={18} aria-hidden="true" />
                  {busy === 'mode'
                    ? '正在切换…'
                    : `切换为${image.render_mode === 'FINISHED_MAP' ? RENDER_MODE_LABELS.BASE_MAP : RENDER_MODE_LABELS.FINISHED_MAP}`}
                </Button>
              </div>
            ) : null}
          </dl>
        </div>
      ) : (
        <fieldset className="grid gap-2">
          <legend className="text-sm font-bold text-tactical-ink">图片出图方式</legend>
          <p className="text-xs leading-5 text-tactical-muted">
            先选择 A 纯净底图 或 B 成品图，再从本地上传或从线上底图库导入。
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
                  aria-label={
                    mode === 'BASE_MAP'
                      ? 'A · 纯净底图（系统绘制点圈与连线）'
                      : 'B · 成品图（保留原图，点线透明）'
                  }
                  checked={renderMode === mode}
                  disabled={!isDraft}
                  onChange={() => setRenderMode(mode)}
                  className="mt-1 h-4 w-4"
                />
                <span>
                  <span className="block text-sm font-bold text-tactical-ink">
                    {mode === 'BASE_MAP'
                      ? 'A · 纯净底图（系统绘制点圈与连线）'
                      : 'B · 成品图（保留原图，点线透明）'}
                  </span>
                  <span className="block text-xs leading-5 text-tactical-muted">
                    {mode === 'BASE_MAP'
                      ? '导入无路线纯净底图 → 画点连线并关联真实采集点坐标 → 出图时系统绘制点圈、点号、连线与分段距离。'
                      : '导入已画好路线的成品图 → 标点连线仅用于定位与关联真实坐标 → 出图时用户点圈与连线透明，只叠加分段距离。'}
                  </span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      )}

      {isDraft ? (
        <div className="grid gap-3 md:grid-cols-2">
          <div className="flex flex-col justify-between gap-3 rounded-lg border border-tactical-border bg-tactical-surface-2 p-3">
            <div>
              <p className="text-sm font-bold text-tactical-ink">方式 1：本地上传</p>
              <p className="mt-0.5 text-xs leading-5 text-tactical-muted">
                从电脑选择本地 JPG / PNG 底图文件直接上传；服务端会校验真实格式、归一化方向并限制解码像素。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label
                className={`inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border-2 border-[color:var(--ui-border)] bg-tactical-surface px-3 text-sm font-bold text-tactical-ink hover:bg-tactical-surface-2 focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-tactical-focus ${
                  busy !== '' ? 'pointer-events-none opacity-50' : ''
                }`}
              >
                <ImageUp size={18} aria-hidden="true" />
                {pendingFile ? pendingFile.name : '选择 JPG / PNG 底图'}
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
                {busy === 'upload'
                  ? '正在上传…'
                  : image
                    ? '确认更换底图'
                    : '上传并启用图片底图模式'}
              </Button>
            </div>
          </div>
          <div className="flex flex-col justify-between gap-3 rounded-lg border border-tactical-accent/50 bg-tactical-surface-2 p-3">
            <div>
              <p className="text-sm font-bold text-tactical-ink">方式 2：从线上底图库导入</p>
              <p className="mt-0.5 text-xs leading-5 text-tactical-muted">
                直接选用「制图台」保存到服务器的纯净底图或成品图，导入后自动按该图类型更新当前赛事出图方式。
              </p>
            </div>
            <div>
              <Button variant="secondary" disabled={busy !== ''} onClick={openLibrary}>
                <Library size={18} aria-hidden="true" />
                从线上底图库导入
              </Button>
            </div>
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
              采集集合在 App 内保存，确认上传后才会出现在布点编辑器的手机采集点池中。
            </p>
            <p className="flex items-center gap-2 text-xs leading-5 text-tactical-muted">
              <ScanLine size={14} aria-hidden="true" />
              采点在草稿态进行；发布后不能再新增采集。
            </p>
          </div>
        </section>
      ) : null}

      <Dialog
        open={libraryOpen}
        onOpenChange={(open) => {
          if (busy.startsWith('import:')) return;
          setLibraryOpen(open);
        }}
        title="从线上底图库导入"
        description={`选择一张已保存到服务器的底图导入当前赛事；导入后按该图类型更新出图方式（当前：${RENDER_MODE_LABELS[renderMode]}）。`}
        className="w-full max-w-2xl"
      >
        <div className="grid gap-3">
          <div role="group" aria-label="底图类型筛选" className="flex flex-wrap items-center gap-2">
            {LIBRARY_FILTERS.map((filter) => (
              <button
                key={filter.value}
                type="button"
                aria-pressed={libraryFilter === filter.value}
                className={`rounded-lg border px-3 py-1.5 text-xs font-bold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus ${
                  libraryFilter === filter.value
                    ? 'border-tactical-accent bg-tactical-surface-2 text-tactical-accent'
                    : 'border-tactical-border bg-tactical-surface text-tactical-muted hover:text-tactical-ink'
                }`}
                onClick={() => setLibraryFilter(filter.value)}
              >
                {filter.label}
              </button>
            ))}
          </div>

          {libraryError ? (
            <p role="alert" className="text-sm font-bold text-tactical-danger">
              {libraryError}
            </p>
          ) : null}

          {libraryLoading ? (
            <p role="status" className="text-sm leading-6 text-tactical-muted">
              正在读取线上底图库…
            </p>
          ) : !libraryItems ? (
            <p className="text-sm leading-6 text-tactical-muted">
              {libraryError ? '读取失败，请关闭弹窗后重试。' : '尚未取得底图库列表。'}
            </p>
          ) : filteredAssets.length === 0 ? (
            <p className="rounded-lg border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
              {libraryFilter === 'ALL'
                ? '线上底图库还没有底图。请先到顶部导航「制图台」绘制并保存到线上底图库。'
                : '该类型下暂无底图，请切换筛选条件或先到「制图台」保存。'}
            </p>
          ) : (
            <div className="grid max-h-[46vh] gap-3 overflow-y-auto pr-1 sm:grid-cols-2">
              {filteredAssets.map((asset) => {
                const importing = busy === `import:${asset.id}`;
                return (
                  <article
                    key={asset.id}
                    className="flex flex-col justify-between gap-3 rounded-xl border border-tactical-border bg-tactical-surface-2 p-3"
                  >
                    <div className="grid gap-2">
                      <LibraryThumb assetId={asset.id} alt={`底图库素材 ${asset.name}`} />
                      <div className="flex items-start justify-between gap-2">
                        <p className="min-w-0 truncate text-sm font-bold text-tactical-ink">
                          {asset.name}
                        </p>
                        <Badge tone={asset.render_mode === 'BASE_MAP' ? 'neutral' : 'warning'}>
                          {asset.render_mode === 'BASE_MAP' ? '纯净底图' : '成品图'}
                        </Badge>
                      </div>
                      <p className="text-xs leading-5 text-tactical-muted tabular-nums">
                        尺寸 {asset.width_px} × {asset.height_px} px
                      </p>
                      <p className="truncate text-xs leading-5 text-tactical-muted">
                        来源：线上底图库 · {asset.original_filename}
                      </p>
                    </div>
                    <Button
                      disabled={busy !== ''}
                      onClick={() => void importAsset(asset)}
                    >
                      {importing ? '正在导入…' : '导入此图到当前赛事'}
                    </Button>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </Dialog>
    </Card>
  );
}
