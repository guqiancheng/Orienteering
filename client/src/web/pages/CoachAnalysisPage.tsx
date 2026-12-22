import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, RefreshCw, ShieldAlert } from 'lucide-react';
import { Badge, Button, Card } from '../../shared/ui';
import {
  MetricTile,
  TimeRangeFilter,
  type TimeRangeBasisOption,
  type TimeRangeSelection,
} from '../ui';
import { WEB_ROUTES, eventDetailPath } from '../paths';
import { AdminLayout } from './AdminLayout';
import {
  fetchEventBaseImage,
  getAdminEvent,
  getEventHistory,
  type AdminEventDetail,
} from './adminApi';
import { useAdminFailure } from './useAdminFailure';
import { formatTimestamp } from './view';
import {
  ANALYSIS_SCOPE_OPTIONS,
  CoachAnalysisMap,
  GHOST_MAX_RUNNERS,
  GhostReplayPanel,
  LegDetourTable,
  OWNER_TYPE_LABELS,
  RegistrationPanel,
  SCOPE_LABELS,
  StopHotspotPanel,
  getEventAnalysisInRange,
  normalizeAnalysisScope,
  previewKey,
  toAnalysisTimeQuery,
  type AnalysisScope,
  type EventAnalysis,
  type TrackPreview,
} from '../analysis';

export type TrackOwnerInfo = {
  bib?: string | null;
  player_name?: string | null;
};

export function formatTrackPreviewOwner(
  preview: Pick<TrackPreview, 'owner_type' | 'owner_id'>,
  runOwners: Record<number, TrackOwnerInfo>,
): string {
  const meta = preview.owner_type === 'RACE' ? runOwners[preview.owner_id] : undefined;
  const bib = meta?.bib?.trim();
  const playerName = meta?.player_name?.trim();
  if (bib && playerName) return `#${bib} ${playerName}`;
  if (playerName) return playerName;
  if (bib) return `#${bib}`;
  return `#${preview.owner_id}`;
}

export const COACH_ANALYSIS_BASIS_OPTIONS: readonly TimeRangeBasisOption[] = [
  { value: 'started', label: '轨迹开始时间' },
];

export const DEFAULT_COACH_ANALYSIS_TIME_RANGE: TimeRangeSelection = {
  preset: 'ALL',
  basis: 'started',
  customStart: '',
  customEnd: '',
};

export function CoachAnalysisPage() {
  const params = useParams();
  const navigate = useNavigate();
  const reportFailure = useAdminFailure();
  const [searchParams] = useSearchParams();
  const eventId = params.eventId && /^\d+$/.test(params.eventId) ? Number(params.eventId) : null;
  const [scope, setScope] = useState<AnalysisScope>(() =>
    normalizeAnalysisScope(searchParams.get('scope')),
  );
  const [timeRange, setTimeRange] = useState<TimeRangeSelection>(
    DEFAULT_COACH_ANALYSIS_TIME_RANGE,
  );
  const [unfilteredCounts, setUnfilteredCounts] = useState<Record<string, number>>({});

  const [event, setEvent] = useState<AdminEventDetail | null>(null);
  const [loadingEvent, setLoadingEvent] = useState(true);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [runOwners, setRunOwners] = useState<Record<number, TrackOwnerInfo>>({});

  const [analysis, setAnalysis] = useState<EventAnalysis | null>(null);
  const [loadingAnalysis, setLoadingAnalysis] = useState(true);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [error, setError] = useState('');
  const [selectedPreviewKeys, setSelectedPreviewKeys] = useState<string[]>([]);
  const timeQuery = useMemo(() => toAnalysisTimeQuery(timeRange), [timeRange]);
  const { startAt, endAt } = timeQuery;

  useEffect(() => {
    if (eventId === null) {
      setEvent(null);
      setLoadingEvent(false);
      return;
    }
    let cancelled = false;
    let createdUrl: string | null = null;
    setEvent(null);
    setImageUrl(null);
    setLoadingEvent(true);
    void (async () => {
      try {
        const detail = await getAdminEvent(eventId);
        if (cancelled) return;
        setEvent(detail);
        try {
          const history = await getEventHistory(eventId);
          if (!cancelled) {
            const owners: Record<number, TrackOwnerInfo> = {};
            for (const run of history.all_runs ?? []) {
              owners[run.run_id] = { bib: run.bib, player_name: run.player_name };
            }
            setRunOwners(owners);
          }
        } catch {
          if (!cancelled) setRunOwners({});
        }
        if (detail.map_mode === 'IMAGE') {
          try {
            const blob = await fetchEventBaseImage(eventId);
            if (cancelled) return;
            createdUrl = URL.createObjectURL(blob);
            setImageUrl(createdUrl);
          } catch {
            if (!cancelled) setImageUrl(null);
          }
        }
      } catch (err) {
        if (!cancelled) setError(reportFailure(err));
      } finally {
        if (!cancelled) setLoadingEvent(false);
      }
    })();
    return () => {
      cancelled = true;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [eventId, reportFailure]);

  useEffect(() => {
    setSelectedPreviewKeys([]);
    if (eventId === null) {
      setAnalysis(null);
      setError('赛事 ID 无效。');
      setLoadingAnalysis(false);
      return;
    }
    const controller = new AbortController();
    setLoadingAnalysis(true);
    setError('');
    setAnalysis(null);
    getEventAnalysisInRange(eventId, scope, { startAt, endAt }, controller.signal)
      .then((response) => {
        if (controller.signal.aborted) return;
        setAnalysis(response);
        if (startAt === undefined && endAt === undefined) {
          setUnfilteredCounts((current) => ({ ...current, [scope]: response.track_count }));
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setAnalysis(null);
        setError(reportFailure(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingAnalysis(false);
      });
    return () => controller.abort();
  }, [eventId, scope, startAt, endAt, refreshNonce, reportFailure]);

  const previews = useMemo(() => analysis?.previews ?? [], [analysis]);
  const previewKeys = useMemo(() => previews.map(previewKey), [previews]);
  const selectedKeys = useMemo(() => {
    const valid = selectedPreviewKeys.filter((key) => previewKeys.includes(key));
    if (valid.length > 0) return valid.slice(0, GHOST_MAX_RUNNERS);
    return previewKeys.length > 0 ? [previewKeys[0]] : [];
  }, [previewKeys, selectedPreviewKeys]);
  const selectedPreviews = useMemo(
    () => previews.filter((preview) => selectedKeys.includes(previewKey(preview))),
    [previews, selectedKeys],
  );
  const selectedKey = selectedKeys[0] ?? '';
  const togglePreview = (key: string) => {
    setSelectedPreviewKeys((current) => {
      const valid = current.filter((item) => previewKeys.includes(item));
      const effective = valid.length > 0 ? valid : previewKeys.length > 0 ? [previewKeys[0]] : [];
      if (effective.includes(key)) {
        return effective.length > 1 ? effective.filter((item) => item !== key) : effective;
      }
      if (effective.length >= GHOST_MAX_RUNNERS) return effective;
      return [...effective, key];
    });
  };
  const selectAllPreviews = () => {
    setSelectedPreviewKeys(previewKeys.slice(0, GHOST_MAX_RUNNERS));
  };
  const resetPreviews = () => {
    setSelectedPreviewKeys(previewKeys.length > 0 ? [previewKeys[0]] : []);
  };
  const totalTrackCount = unfilteredCounts[scope] ?? analysis?.track_count ?? 0;

  const controlCount = useMemo(() => {
    if (event) {
      return (event.checkpoints ?? []).filter((checkpoint) => checkpoint.kind === 'CONTROL')
        .length;
    }
    const maxToSeq = (analysis?.leg_detours ?? []).reduce(
      (max, detour) => Math.max(max, detour.to_seq),
      0,
    );
    return Math.max(0, maxToSeq - 1);
  }, [event, analysis]);

  const mapMode = event?.map_mode ?? (analysis?.registration ? 'IMAGE' : 'ONLINE');

  return (
    <AdminLayout
      title="教练分析台"
      description="聚合正式赛/训练轨迹热力网格、IMAGE 像素配准精度、分段绕行系数与停顿热点，并按需懒加载完整分段回放。"
      backgroundVariant="xray"
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            className="min-h-11 px-3 py-1.5 text-sm"
            onClick={() => navigate(event ? eventDetailPath(event.id) : WEB_ROUTES.EVENTS)}
          >
            <ArrowLeft size={16} aria-hidden="true" />
            {event ? '返回赛事详情' : '返回赛事列表'}
          </Button>
          <Button
            variant="secondary"
            className="min-h-11 px-3 py-1.5 text-sm"
            disabled={loadingAnalysis}
            onClick={() => setRefreshNonce((value) => value + 1)}
          >
            <RefreshCw size={16} aria-hidden="true" />
            刷新分析
          </Button>
        </div>
      }
    >
      <div className="grid gap-4">
        <Card className="grid gap-3" aria-labelledby="coach-filter-title">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 id="coach-filter-title" className="text-lg font-bold">
                轨迹范围筛选
              </h2>
              <p className="mt-1 text-sm leading-6 text-tactical-muted">
                切换筛选会请求服务端重新聚合热力网格、绕行与停顿热点；对比模式合并正式赛与训练轨迹。
              </p>
            </div>
            <div
              role="group"
              aria-label="教练分析范围筛选"
              className="flex flex-wrap items-center gap-2"
            >
              {ANALYSIS_SCOPE_OPTIONS.map((option) => (
                <Button
                  key={option.value}
                  variant={scope === option.value ? 'primary' : 'secondary'}
                  aria-pressed={scope === option.value}
                  data-testid={`analysis-scope-${option.value}`}
                  title={option.hint}
                  className="min-h-10 px-3 py-1.5 text-sm"
                  onClick={() => setScope(option.value)}
                >
                  {option.label}
                </Button>
              ))}
            </div>
          </div>
          <TimeRangeFilter
            value={timeRange}
            onChange={setTimeRange}
            basisOptions={COACH_ANALYSIS_BASIS_OPTIONS}
            hits={analysis?.track_count ?? 0}
            total={totalTrackCount}
            unit="条轨迹"
            disabled={loadingAnalysis}
          />
          <p className="text-xs leading-5 text-tactical-muted">
            时间筛选按归属运动记录的开始时间过滤轨迹（正式赛取开始时间、训练取开始时间），并将区间纳入分析缓存键；起止日期倒置时不发送时间边界。
          </p>
        </Card>

        {error ? (
          <p
            role="alert"
            data-testid="coach-analysis-error"
            className="flex items-start gap-2 rounded-xl border border-tactical-danger tac-control-surface p-3 text-sm font-bold text-tactical-danger"
          >
            <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            {error}
          </p>
        ) : null}

        {loadingAnalysis && !analysis ? (
          <Card>
            <p className="text-sm leading-6 text-tactical-muted">
              正在加载{SCOPE_LABELS[scope]}教练分析…
            </p>
          </Card>
        ) : null}

        {analysis ? (
          <>
            <div className="grid grid-cols-2 gap-2.5 sm:gap-3 xl:grid-cols-4">
              <MetricTile label="轨迹数" value={analysis.track_count} unit="条" tone="magenta" />
              <MetricTile label="分段数" value={analysis.segment_count} unit="段" tone="green" />
              <MetricTile label="轨迹点数" value={analysis.point_count} unit="点" tone="amber" />
              <MetricTile
                label="分析范围"
                value={SCOPE_LABELS[analysis.scope]}
                hint={`生成于 ${formatTimestamp(analysis.generated_at)}`}
                tone="default"
              />
            </div>

            <div className="grid gap-4 xl:grid-cols-12">
              <Card className="grid gap-3 xl:col-span-8" aria-labelledby="coach-map-title">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 id="coach-map-title" className="text-lg font-bold">
                    热力网格与轨迹叠图
                  </h2>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="neutral">{SCOPE_LABELS[analysis.scope]}</Badge>
                    {(analysis.entry_modes ?? []).map((mode) => (
                      <Badge key={mode} tone={mode === 'MEMBER' ? 'success' : 'neutral'}>
                        {mode === 'MEMBER' ? '队员模式' : '轻量模式'}
                      </Badge>
                    ))}
                  </div>
                </div>
                {loadingEvent && !event ? (
                  <p className="text-sm leading-6 text-tactical-muted">
                    正在加载赛事底图与点位…
                  </p>
                ) : (
                  <div data-no-canvas-drag>
                    <CoachAnalysisMap
                      analysis={analysis}
                      event={
                        event
                          ? {
                              id: event.id,
                              course_revision: event.course_revision,
                              map_mode: event.map_mode,
                              checkpoints: event.checkpoints,
                              image_meta: event.image_meta,
                            }
                          : null
                      }
                      imageUrl={imageUrl}
                      selectedKey={selectedKey}
                    />
                  </div>
                )}
              </Card>

              <Card
                className="grid content-start gap-4 xl:col-span-4"
                aria-labelledby="coach-registration-title"
              >
                <h2 id="coach-registration-title" className="text-lg font-bold">
                  IMAGE 配准精度
                </h2>
                <RegistrationPanel mapMode={mapMode} registration={analysis.registration ?? null} />
                <p className="text-xs leading-5 text-tactical-muted">
                  分析快照缓存键以最后轨迹上传时间绑定；有新分段上传后刷新即可重新聚合。
                </p>
              </Card>
            </div>

            <div className="grid gap-4 xl:grid-cols-2">
              <Card className="grid gap-3" aria-labelledby="coach-detour-title">
                <div>
                  <h2 id="coach-detour-title" className="text-lg font-bold">
                    分段绕行系数
                  </h2>
                  <p className="mt-1 text-xs leading-5 text-tactical-muted">
                    绕行系数 = 平均轨迹距离 / 控制点直线距离；≥ 1.25 提示绕行偏高。
                  </p>
                </div>
                <LegDetourTable
                  detours={analysis.leg_detours ?? []}
                  controlCount={controlCount}
                />
              </Card>

              <Card className="grid gap-3" aria-labelledby="coach-hotspot-title">
                <div>
                  <h2 id="coach-hotspot-title" className="text-lg font-bold">
                    停顿热点
                  </h2>
                  <p className="mt-1 text-xs leading-5 text-tactical-muted">
                    聚合轨迹中持续停留的位置，按停留次数与平均停留时长排序。
                  </p>
                </div>
                <StopHotspotPanel hotspots={analysis.stop_hotspots ?? []} />
              </Card>
            </div>

            <Card className="grid gap-4" aria-labelledby="coach-replay-title">
              <div>
                <h2 id="coach-replay-title" className="text-lg font-bold">
                  Ghost Replay 多人同步回放与 GPX 导出
                </h2>
                <p className="mt-1 text-sm leading-6 text-tactical-muted">
                  服务端仅内联每条轨迹的抽稀预览以控制响应体量；选择 1–{GHOST_MAX_RUNNERS} 条轨迹后，点击“加载选中轨迹分段”才会按需请求其全部有序分段，同步回放并导出 GPX 1.1。
                </p>
              </div>
              {previews.length > 0 ? (
                <div
                  role="group"
                  aria-label="选择轨迹预览"
                  className="flex flex-wrap items-center gap-2"
                >
                  {previews.map((preview) => {
                    const key = previewKey(preview);
                    const ownerLabel = formatTrackPreviewOwner(preview, runOwners);
                    const selected = selectedKeys.includes(key);
                    const full = !selected && selectedKeys.length >= GHOST_MAX_RUNNERS;
                    return (
                      <Button
                        key={key}
                        variant={selected ? 'primary' : 'secondary'}
                        aria-pressed={selected}
                        disabled={full}
                        data-testid={`analysis-preview-${preview.owner_type}-${preview.owner_id}`}
                        title={`轨迹 ID：${preview.owner_type} #${preview.owner_id}`}
                        className="min-h-10 px-3 py-1.5 text-sm"
                        onClick={() => togglePreview(key)}
                      >
                        <span className="inline-flex flex-col items-start text-left leading-tight">
                          <span>
                            {selected ? '✓ ' : ''}
                            {OWNER_TYPE_LABELS[preview.owner_type]} · {ownerLabel}（
                            {preview.segment_count} 段 / {preview.point_count} 点）
                          </span>
                          <span className="text-[11px] font-normal opacity-75">
                            轨迹 ID #{preview.owner_id}
                          </span>
                        </span>
                      </Button>
                    );
                  })}
                </div>
              ) : null}
              <p className="text-xs leading-5 text-tactical-muted">
                已选 {selectedPreviews.length} / {GHOST_MAX_RUNNERS} 条；最多同时回放 {GHOST_MAX_RUNNERS} 条轨迹，取消勾选可移除，至少保留 1 条。
              </p>
              <GhostReplayPanel
                key={analysis.cache_key}
                previews={previews}
                selectedKeys={selectedKeys}
                onSelectAll={selectAllPreviews}
                onReset={resetPreviews}
                labelOf={(preview) => formatTrackPreviewOwner(preview, runOwners)}
                filenameBase={eventId != null ? `event-${eventId}` : undefined}
              />
            </Card>
          </>
        ) : null}
      </div>
    </AdminLayout>
  );
}
