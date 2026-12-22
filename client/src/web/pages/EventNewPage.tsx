import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { ImageUp, Library, MapPin } from 'lucide-react';
import { Badge, Button, Dialog, Field } from '../../shared/ui';
import {
  CommandPalette,
  FORMAT_TAG_OPTIONS,
  MotionGrid,
  MotionGridItem,
  SpotlightCard,
  buildEventCommandItems,
  type EventFormatTagValue,
} from '../ui';
import { WEB_ROUTES, eventCoursePath, eventDetailPath } from '../paths';
import {
  clearImageDraftIntent,
  createAdminEvent,
  fetchMapLibraryAssetImage,
  importEventBaseImageFromLibrary,
  listAdminEventsResponse,
  listMapLibraryAssets,
  saveImageDraftIntent,
  uploadEventBaseImage,
  type MapLibraryAsset,
  type RenderMode,
} from './adminApi';
import { AdminLayout } from './AdminLayout';
import { useAdminFailure } from './useAdminFailure';

interface DraftErrors {
  name?: string;
  gpsRadius?: string;
  adminPin?: string;
  maxRunners?: string;
}

type MapModeChoice = 'ONLINE' | 'IMAGE';
type RenderModeChoice = RenderMode;
type LibraryFilter = 'ALL' | RenderModeChoice;

interface ScenePreset {
  id: string;
  label: string;
  gpsRadius: number;
  maxRunners: number;
  summary: string;
}

const SCENE_PRESETS: ScenePreset[] = [
  {
    id: 'sprint',
    label: '百米定向',
    gpsRadius: 15,
    maxRunners: 50,
    summary: '校园 / 公园短距离，点位密集，建议较小误差半径。',
  },
  {
    id: 'city',
    label: '城市中距离',
    gpsRadius: 25,
    maxRunners: 50,
    summary: '城市公园与街区，兼顾定位精度与容错。',
  },
  {
    id: 'mountain',
    label: '山地长距离',
    gpsRadius: 40,
    maxRunners: 30,
    summary: '山地林区 GPS 漂移较大，放宽误差半径并控制规模。',
  },
];

const MAP_MODE_OPTIONS: Array<{ value: MapModeChoice; label: string; hint: string }> = [
  {
    value: 'ONLINE',
    label: '在线高德',
    hint: '创建后直达高德地图选点页，选点即得坐标并自动连线；无需手机采集点。',
  },
  {
    value: 'IMAGE',
    label: '图片底图模式',
    hint: '未在右侧暂存底图时，创建后进入详情页，选择 A 纯净底图或 B 成品图并从本地或线上底图库导入。也可在右侧直接暂存底图，创建时自动上传或绑定并直达编辑页。',
  },
];

const RENDER_MODE_LABELS: Record<RenderModeChoice, string> = {
  BASE_MAP: 'A · 纯净底图',
  FINISHED_MAP: 'B · 成品图',
};

const RENDER_MODE_OPTIONS: Array<{ value: RenderModeChoice; label: string; hint: string }> = [
  {
    value: 'BASE_MAP',
    label: 'A · 纯净底图（系统绘制点圈与连线）',
    hint: '导入无路线纯净底图 → 画点连线并关联真实采集点坐标 → 出图时系统绘制点圈、点号、连线与分段距离。',
  },
  {
    value: 'FINISHED_MAP',
    label: 'B · 成品图（保留原图，点线透明）',
    hint: '导入已画好路线的成品图 → 标点连线仅用于定位与关联真实坐标 → 出图时用户点圈与连线透明，只叠加分段距离。',
  },
];

const LIBRARY_FILTERS: Array<{ value: LibraryFilter; label: string }> = [
  { value: 'ALL', label: '全部' },
  { value: 'BASE_MAP', label: '纯净底图' },
  { value: 'FINISHED_MAP', label: '成品图' },
];

async function loadEventNewCommandItems() {
  const response = await listAdminEventsResponse();
  return buildEventCommandItems(response.items);
}

const ACCEPTED_IMAGE_TYPES = ['image/jpeg', 'image/png'];

function isAcceptedImage(file: File): boolean {
  const type = file.type.toLowerCase();
  if (ACCEPTED_IMAGE_TYPES.includes(type)) return true;
  return /\.(jpe?g|png)$/i.test(file.name);
}

const ONLINE_STEPS = [
  { title: '创建草稿', detail: '按左侧基础信息生成在线高德赛事草稿。' },
  { title: '直达高德选点页', detail: '创建成功后自动进入高德地图选点页，无需在详情页中转。' },
  { title: '选点即得坐标', detail: '地图上依次点选起点、打卡点与终点，自动连线并保存路线。' },
];

const IMAGE_STEPS = [
  { title: '创建赛事草稿', detail: '按左侧基础信息生成图片底图模式草稿。' },
  { title: '自动上传或绑定底图', detail: '已暂存本地图片或已选定线上底图时自动完成上传 / 绑定。' },
  { title: '直达对应编辑页', detail: '成功直达图片布点编辑页；未选底图或处理失败时进入详情页兜底重试。' },
];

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
    <div className="grid h-28 w-full place-items-center rounded-lg border border-dashed border-tactical-border tac-glass-nested text-xs text-tactical-muted">
      {failed ? '预览不可用' : '正在加载预览…'}
    </div>
  );
}

function StepList({ steps }: { steps: Array<{ title: string; detail: string }> }) {
  return (
    <ol className="grid gap-2.5">
      {steps.map((step, index) => (
        <li key={step.title} className="flex items-start gap-3 text-sm leading-6">
          <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border border-tactical-border-strong tac-control-surface text-xs font-bold tabular-nums text-tactical-accent">
            {index + 1}
          </span>
          <span className="text-tactical-muted">
            <strong className="font-bold text-tactical-ink">{step.title}</strong>：{step.detail}
          </span>
        </li>
      ))}
    </ol>
  );
}

export function EventNewPage() {
  const navigate = useNavigate();
  const reportFailure = useAdminFailure();
  const [name, setName] = useState('');
  const [gpsRadius, setGpsRadius] = useState('25');
  const [adminPin, setAdminPin] = useState('');
  const [maxRunners, setMaxRunners] = useState('50');
  const [formatTag, setFormatTag] = useState<EventFormatTagValue>('STANDARD');
  const [mapMode, setMapMode] = useState<MapModeChoice>('ONLINE');
  const [activePreset, setActivePreset] = useState<string | null>(null);
  const [renderMode, setRenderMode] = useState<RenderModeChoice>('BASE_MAP');
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [selectedAsset, setSelectedAsset] = useState<MapLibraryAsset | null>(null);
  const [imageError, setImageError] = useState('');
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [libraryFilter, setLibraryFilter] = useState<LibraryFilter>('ALL');
  const [libraryItems, setLibraryItems] = useState<MapLibraryAsset[] | null>(null);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [libraryError, setLibraryError] = useState('');
  const [partialDraft, setPartialDraft] = useState<{
    id: number;
    name: string;
    error: string;
  } | null>(null);
  const [errors, setErrors] = useState<DraftErrors>({});
  const [failure, setFailure] = useState('');
  const [submitting, setSubmitting] = useState(false);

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

  const applyPreset = (preset: ScenePreset) => {
    setGpsRadius(String(preset.gpsRadius));
    setMaxRunners(String(preset.maxRunners));
    setActivePreset(preset.id);
    setErrors((previous) => ({
      ...previous,
      gpsRadius: undefined,
      maxRunners: undefined,
    }));
  };

  const chooseRenderMode = (mode: RenderModeChoice) => {
    setRenderMode(mode);
    if (selectedAsset && selectedAsset.render_mode !== mode) {
      setSelectedAsset(null);
      setImageError('已切换底图类型，请重新从线上底图库挑选对应素材，或改用本地图片上传。');
    }
  };

  const pickLocalFile = (file: File | null) => {
    setImageError('');
    if (!file) return;
    if (!isAcceptedImage(file)) {
      setImageError('仅支持 JPG 或 PNG 图片；PDF 请先转成图片再上传。');
      return;
    }
    setPendingFile(file);
    setSelectedAsset(null);
  };

  const pickLibraryAsset = (asset: MapLibraryAsset) => {
    setSelectedAsset(asset);
    setPendingFile(null);
    setRenderMode(asset.render_mode);
    setImageError('');
    setLibraryOpen(false);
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
  const stagedLabel = pendingFile
    ? `本地图片「${pendingFile.name}」`
    : selectedAsset
      ? `线上底图「${selectedAsset.name}」（${RENDER_MODE_LABELS[selectedAsset.render_mode]}）`
      : '';

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting || partialDraft) return;
    const nextErrors: DraftErrors = {};
    const trimmedName = name.trim();
    const radius = Number(gpsRadius);
    const runners = Number(maxRunners);

    if (!trimmedName) nextErrors.name = '请输入赛事名称。';
    else if (trimmedName.length > 200) nextErrors.name = '赛事名称不能超过 200 个字符。';
    if (!Number.isInteger(radius) || radius < 5 || radius > 100) {
      nextErrors.gpsRadius = 'GPS 容许误差半径需为 5 到 100 之间的整数（米）。';
    }
    if (adminPin.length < 4 || adminPin.length > 32) {
      nextErrors.adminPin = '管理员 PIN 需为 4 到 32 个字符。';
    }
    if (!Number.isInteger(runners) || runners < 1 || runners > 50) {
      nextErrors.maxRunners = '参赛容量需为 1 到 50 之间的整数。';
    }

    setErrors(nextErrors);
    setFailure('');
    setImageError('');
    if (Object.keys(nextErrors).length > 0) return;

    setSubmitting(true);
    try {
      const created = await createAdminEvent({
        name: trimmedName,
        gps_radius_m: radius,
        admin_pin: adminPin,
        max_runners: runners,
        map_mode: mapMode,
        format_tag: formatTag,
      });
      if (mapMode === 'ONLINE') {
        // ONLINE goes straight to AMap point picking; no detail stopover.
        navigate(eventCoursePath(created.id), { replace: true });
        return;
      }
      if (pendingFile || selectedAsset) {
        try {
          if (pendingFile) {
            await uploadEventBaseImage(created.id, pendingFile, renderMode);
          } else if (selectedAsset) {
            await importEventBaseImageFromLibrary(created.id, selectedAsset.id);
          }
          clearImageDraftIntent(created.id);
          navigate(eventCoursePath(created.id), { replace: true });
        } catch (baseErr) {
          const message = reportFailure(baseErr) || '底图处理失败，请稍后重试。';
          saveImageDraftIntent(created.id, renderMode);
          setPartialDraft({ id: created.id, name: trimmedName, error: message });
        }
        return;
      }
      // No base picture staged yet: keep the IMAGE draft and let the detail page import it.
      saveImageDraftIntent(created.id, renderMode);
      navigate(eventDetailPath(created.id), { replace: true });
    } catch (err) {
      setFailure(reportFailure(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AdminLayout
      title="新建赛事"
      description="填写基础信息并选择地图模式：在线高德创建后直达选点页，图片底图模式可随创建自动上传或绑定底图并直达编辑页。"
      backgroundVariant="blueprint"
    >
      <form onSubmit={onSubmit} noValidate aria-label="新建赛事">
        <MotionGrid className="grid items-start gap-5 lg:grid-cols-12">
          <MotionGridItem className="lg:col-span-5">
            <SpotlightCard interactive={false} className="p-5 sm:p-6">
              <section aria-labelledby="event-basic-title" className="grid gap-4">
                <header className="flex items-start justify-between gap-3 border-b border-tactical-divider pb-3">
                  <div>
                    <h2 id="event-basic-title" className="text-lg font-bold text-tactical-ink">
                      基础信息
                    </h2>
                    <p className="mt-0.5 text-xs leading-5 text-tactical-muted">
                      赛事名称、GPS 误差半径、管理员 PIN 与参赛容量。
                    </p>
                  </div>
                  <Badge tone="neutral">草稿</Badge>
                </header>

                <div className="grid items-start gap-4">
                  <Field
                    id="event-name"
                    label="赛事名称 *"
                    required
                    containerClassName="content-start self-start"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    error={errors.name}
                    hint="会印在比赛地图标题上。"
                  />
                  <Field
                    id="event-gps-radius"
                    label="GPS 容许误差半径（米） *"
                    required
                    containerClassName="content-start self-start"
                    type="number"
                    inputMode="numeric"
                    min={5}
                    max={100}
                    value={gpsRadius}
                    onChange={(event) => {
                      setGpsRadius(event.target.value);
                      setActivePreset(null);
                    }}
                    error={errors.gpsRadius}
                    hint={'百米定向常用 15–20\u00A0m，中距离常用 30–50\u00A0m。'}
                  />
                  <Field
                    id="event-admin-pin"
                    label="App 管理员 PIN *"
                    required
                    containerClassName="content-start self-start"
                    type="password"
                    autoComplete="new-password"
                    value={adminPin}
                    onChange={(event) => setAdminPin(event.target.value)}
                    error={errors.adminPin}
                    hint="现场工作人员在 App 内进入赛事管理模式时使用，4–32 个字符。"
                  />
                  <Field
                    id="event-max-runners"
                    label="参赛容量 *"
                    required
                    containerClassName="content-start self-start"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={50}
                    value={maxRunners}
                    onChange={(event) => {
                      setMaxRunners(event.target.value);
                      setActivePreset(null);
                    }}
                    error={errors.maxRunners}
                    hint="单场最多 50 名选手。"
                  />
                  <fieldset className="grid gap-2">
                    <legend className="text-sm font-bold text-tactical-ink">赛制标签 *</legend>
                    <p className="text-xs leading-5 text-tactical-muted">
                      用于列表徽章展示与筛选维度，不改变核心计分与判卡规则。
                    </p>
                    <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="赛制标签">
                      {FORMAT_TAG_OPTIONS.map((option) => {
                        const selected = formatTag === option.value;
                        return (
                          <label
                            key={option.value}
                            className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-tactical-focus ${
                              selected
                                ? 'border-tactical-accent tac-control-surface'
                                : 'border-tactical-border tac-glass-nested'
                            }`}
                          >
                            <input
                              type="radio"
                              name="format-tag"
                              value={option.value}
                              aria-label={option.label}
                              checked={selected}
                              onChange={() => setFormatTag(option.value)}
                              className="mt-1 h-4 w-4 accent-[var(--tactical-accent)]"
                            />
                            <span>
                              <span className="block text-sm font-bold text-tactical-ink">
                                {option.label}
                              </span>
                              <span className="block text-xs leading-5 text-tactical-muted">
                                {option.hint}
                              </span>
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </fieldset>
                </div>

                {failure ? (
                  <p role="alert" className="text-sm font-bold text-tactical-danger">
                    {failure}
                  </p>
                ) : null}

                <div className="flex flex-wrap items-center gap-2 border-t border-tactical-divider pt-4">
                  <Button type="submit" disabled={submitting || partialDraft !== null}>
                    {submitting ? '正在创建…' : partialDraft ? '草稿已创建' : '创建草稿'}
                  </Button>
                  <Button variant="secondary" onClick={() => navigate(WEB_ROUTES.EVENTS)}>
                    取消
                  </Button>
                </div>
              </section>
            </SpotlightCard>
          </MotionGridItem>

          <MotionGridItem className="lg:col-span-7">
            <SpotlightCard interactive={false} className="p-5 sm:p-6">
              <section aria-labelledby="event-mode-title" className="grid gap-4">
                <header className="flex items-start justify-between gap-3 border-b border-tactical-divider pb-3">
                  <div>
                    <h2 id="event-mode-title" className="text-lg font-bold text-tactical-ink">
                      地图模式工作区
                    </h2>
                    <p className="mt-0.5 text-xs leading-5 text-tactical-muted">
                      选择在线高德或图片底图模式，下方内容随模式切换。
                    </p>
                  </div>
                  <Badge tone="success">{mapMode === 'ONLINE' ? '在线高德' : '图片底图模式'}</Badge>
                </header>

                <fieldset className="grid gap-2">
                  <legend className="text-sm font-bold text-tactical-ink">地图模式</legend>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {MAP_MODE_OPTIONS.map((option) => (
                      <label
                        key={option.value}
                        className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-tactical-focus ${
                          mapMode === option.value
                            ? 'border-tactical-accent tac-control-surface'
                            : 'border-tactical-border tac-glass-nested'
                        }`}
                      >
                        <input
                          type="radio"
                          name="map-mode"
                          value={option.value}
                          aria-label={option.label}
                          checked={mapMode === option.value}
                          onChange={() => setMapMode(option.value)}
                          className="mt-1 h-4 w-4 accent-[var(--tactical-accent)]"
                        />
                        <span>
                          <span className="block text-sm font-bold text-tactical-ink">{option.label}</span>
                          <span className="block text-xs leading-5 text-tactical-muted">{option.hint}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                </fieldset>

                {mapMode === 'ONLINE' ? (
                  <section aria-labelledby="online-preset-title" className="grid gap-4">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <h3 id="online-preset-title" className="text-base font-bold text-tactical-ink">
                        场景快捷预设
                      </h3>
                      <span className="text-xs text-tactical-muted">
                        点击预设一键回填 GPS 容许误差半径与参赛容量
                      </span>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-3">
                      {SCENE_PRESETS.map((preset) => {
                        const active = activePreset === preset.id;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            data-testid={`scene-preset-${preset.id}`}
                            aria-pressed={active}
                            onClick={() => applyPreset(preset)}
                            className={`tac-float-card flex flex-col items-start gap-1.5 rounded-xl border p-3 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus ${
                              active
                                ? 'border-tactical-accent tac-control-surface'
                                : 'border-tactical-border tac-glass-nested hover:border-tactical-border-strong'
                            }`}
                          >
                            <span className="flex w-full items-center justify-between gap-2">
                              <span className="text-sm font-bold text-tactical-ink">{preset.label}</span>
                              <span className="rounded-full border border-tactical-border px-2 py-0.5 text-xs font-bold tabular-nums text-tactical-accent">
                                {preset.gpsRadius} m
                              </span>
                            </span>
                            <span className="text-xs leading-5 text-tactical-muted">{preset.summary}</span>
                          </button>
                        );
                      })}
                    </div>
                    <div className="grid gap-3 rounded-xl border border-tactical-border tac-glass-nested p-4">
                      <h3 className="flex items-center gap-2 text-base font-bold text-tactical-ink">
                        <MapPin size={18} aria-hidden="true" className="text-tactical-accent" />
                        创建后直达高德选点页
                      </h3>
                      <StepList steps={ONLINE_STEPS} />
                    </div>
                  </section>
                ) : (
                  <section aria-labelledby="image-setup-title" className="grid gap-4">
                    <fieldset className="grid gap-2">
                      <legend id="image-setup-title" className="text-sm font-bold text-tactical-ink">
                        底图类型
                      </legend>
                      <p className="text-xs leading-5 text-tactical-muted">
                        先选择 A 纯净底图或 B 成品图，再从本地暂存图片或从线上底图库挑选。
                      </p>
                      <div className="grid gap-2 sm:grid-cols-2">
                        {RENDER_MODE_OPTIONS.map((option) => (
                          <label
                            key={option.value}
                            className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-tactical-focus ${
                              renderMode === option.value
                                ? 'border-tactical-accent tac-control-surface'
                                : 'border-tactical-border tac-glass-nested'
                            }`}
                          >
                            <input
                              type="radio"
                              name="event-render-mode"
                              value={option.value}
                              aria-label={option.label}
                              checked={renderMode === option.value}
                              onChange={() => chooseRenderMode(option.value)}
                              className="mt-1 h-4 w-4 accent-[var(--tactical-accent)]"
                            />
                            <span>
                              <span className="block text-sm font-bold text-tactical-ink">
                                {option.label}
                              </span>
                              <span className="block text-xs leading-5 text-tactical-muted">
                                {option.hint}
                              </span>
                            </span>
                          </label>
                        ))}
                      </div>
                    </fieldset>

                    <div className="grid gap-3 md:grid-cols-2">
                      <div className="flex flex-col justify-between gap-3 rounded-xl border border-tactical-border tac-glass-nested p-3">
                        <div>
                          <p className="text-sm font-bold text-tactical-ink">方式 1：本地图片暂存</p>
                          <p className="mt-0.5 text-xs leading-5 text-tactical-muted">
                            选择本地 JPG / PNG 底图，创建草稿后自动上传并直达对应编辑页。
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <label
                            className={`inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border-2 border-[color:var(--ui-border)] tac-control-surface px-3 text-sm font-bold text-tactical-ink hover:bg-tactical-surface-2 focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-tactical-focus ${
                              submitting ? 'pointer-events-none opacity-50' : ''
                            }`}
                          >
                            <ImageUp size={18} aria-hidden="true" />
                            <span className="max-w-[180px] truncate">
                              {pendingFile ? pendingFile.name : '选择 JPG / PNG 底图'}
                            </span>
                            <input
                              type="file"
                              accept="image/jpeg,image/png"
                              className="sr-only"
                              data-testid="image-file-input"
                              disabled={submitting}
                              onChange={(inputEvent) => {
                                const file = inputEvent.target.files?.[0] ?? null;
                                inputEvent.target.value = '';
                                pickLocalFile(file);
                              }}
                            />
                          </label>
                          {pendingFile ? (
                            <Button variant="secondary" onClick={() => setPendingFile(null)}>
                              移除
                            </Button>
                          ) : null}
                        </div>
                      </div>

                      <div className="flex flex-col justify-between gap-3 rounded-xl border border-tactical-border tac-glass-nested p-3">
                        <div>
                          <p className="text-sm font-bold text-tactical-ink">
                            方式 2：从线上底图库挑选
                          </p>
                          <p className="mt-0.5 text-xs leading-5 text-tactical-muted">
                            复用「制图台」保存到服务器的纯净底图或成品图，创建草稿后自动绑定。
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button variant="secondary" disabled={submitting} onClick={openLibrary}>
                            <Library size={18} aria-hidden="true" />
                            从线上底图库挑选
                          </Button>
                          {selectedAsset ? (
                            <span className="max-w-[180px] truncate text-xs font-bold text-tactical-accent">
                              已选：{selectedAsset.name}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </div>

                    {imageError ? (
                      <p role="alert" className="text-sm font-bold text-tactical-danger">
                        {imageError}
                      </p>
                    ) : null}

                    {pendingFile || selectedAsset ? (
                      <p
                        role="status"
                        className="rounded-xl border border-tactical-border-strong tac-control-surface px-3 py-2 text-xs leading-5 text-tactical-ink"
                      >
                        已暂存：{stagedLabel}。创建草稿后将自动{pendingFile ? '上传' : '绑定'}
                        ，无需再次手动导入。
                      </p>
                    ) : null}

                    <div className="grid gap-3 rounded-xl border border-tactical-border tac-glass-nested p-4">
                      <h3 className="text-base font-bold text-tactical-ink">创建后一步直达</h3>
                      <StepList steps={IMAGE_STEPS} />
                    </div>
                  </section>
                )}
              </section>
            </SpotlightCard>
          </MotionGridItem>

          {partialDraft ? (
            <MotionGridItem className="lg:col-span-12">
              <div
                role="alert"
                className="grid gap-3 rounded-xl border border-tactical-danger tac-control-surface p-4"
              >
                <p className="text-sm font-bold text-tactical-danger">
                  赛事草稿「{partialDraft.name}」已创建（编号 {partialDraft.id}），但底图处理失败：
                  {partialDraft.error}
                </p>
                <p className="text-xs leading-5 text-tactical-muted">
                  草稿已保留，请勿重复创建新赛事；可前往赛事详情页重试导入 A 纯净底图或 B 成品图。
                </p>
                <div>
                  <Button onClick={() => navigate(eventDetailPath(partialDraft.id))}>
                    前往赛事详情重试
                  </Button>
                </div>
              </div>
            </MotionGridItem>
          ) : null}
        </MotionGrid>
      </form>

      <Dialog
        open={libraryOpen}
        onOpenChange={setLibraryOpen}
        title="从线上底图库挑选"
        description={`选择一张已保存到服务器的底图，创建赛事草稿时将自动绑定（当前底图类型：${RENDER_MODE_LABELS[renderMode]}）。`}
        className="w-full max-w-4xl"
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
                    ? 'border-tactical-accent tac-control-surface text-tactical-accent'
                    : 'border-tactical-border tac-glass-nested text-tactical-muted hover:text-tactical-ink'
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
            <div className="grid max-h-[54vh] gap-3 overflow-y-auto pr-1 sm:grid-cols-2 lg:grid-cols-3">
              {filteredAssets.map((asset) => (
                <article
                  key={asset.id}
                  className="tac-float-card flex flex-col justify-between gap-3 rounded-xl border border-tactical-border tac-glass-nested p-3"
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
                  </div>
                  <Button onClick={() => pickLibraryAsset(asset)}>
                    {selectedAsset?.id === asset.id ? '已选用此底图' : '选用此底图'}
                  </Button>
                </article>
              ))}
            </div>
          )}
        </div>
      </Dialog>

      <CommandPalette
        onNavigate={(path) => navigate(path)}
        loadSearchItems={loadEventNewCommandItems}
      />
    </AdminLayout>
  );
}
