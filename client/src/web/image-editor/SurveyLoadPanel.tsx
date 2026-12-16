import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { Badge, Button, Dialog } from '../../shared/ui';
import {
  listSurveyCollections,
  loadSurveyCollection,
  type AdminEventDetail,
  type SurveyCollectionSummary,
} from '../pages/adminApi';
import { useAdminFailure } from '../pages/useAdminFailure';
import { formatTimestamp } from '../pages/view';

function collectionLabel(collection: SurveyCollectionSummary): string {
  const name = collection.name?.trim() || `集合 ${collection.id}`;
  return `${name}（${collection.point_count} 点 · ${formatTimestamp(collection.created_at)}）`;
}

interface SurveyLoadPanelProps {
  event: AdminEventDetail;
  disabled?: boolean;
  /** Called with the reloaded checkpoints after a confirmed load. */
  onLoaded: (result: Awaited<ReturnType<typeof loadSurveyCollection>>) => Promise<void> | void;
}

/**
 * Confirms one uploaded App survey collection as the draft course.  Loading
 * replaces the checkpoints (WGS84 → GCJ-02) and keeps centres whose stable
 * `client_point_id` still exists, so the admin always reviews them again.
 */
export function SurveyLoadPanel({ event, disabled = false, onLoaded }: SurveyLoadPanelProps) {
  const reportFailure = useAdminFailure();
  const [collections, setCollections] = useState<SurveyCollectionSummary[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(false);
  const [selectedId, setSelectedId] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const refresh = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const items = await listSurveyCollections(event.id);
      setCollections(items);
      setSelectedId((current) =>
        items.some((item) => String(item.id) === current) ? current : '',
      );
    } catch (err) {
      setCollections(null);
      setLoadError(reportFailure(err));
    } finally {
      setLoading(false);
    }
  }, [event.id, reportFailure]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const selected = collections?.find((item) => String(item.id) === selectedId) ?? null;

  const confirmLoad = async () => {
    if (!selected) return;
    setBusy(true);
    setLoadError('');
    setNotice('');
    try {
      const result = await loadSurveyCollection(event.id, selected.id);
      setNotice(`已载入「${selected.name?.trim() || `集合 ${selected.id}`}」，路线版本 ${result.course_revision}。`);
      await onLoaded(result);
    } catch (err) {
      setLoadError(reportFailure(err));
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  return (
    <section
      aria-labelledby="survey-load-title"
      className="grid min-w-0 gap-3 rounded-xl border border-tactical-border bg-tactical-glass p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h4 id="survey-load-title" className="text-base font-bold text-tactical-ink">
            载入手机采集集合
          </h4>
          <p className="mt-1 text-xs leading-5 text-tactical-muted">
            只载入已上传成功的集合；点「确认载入」才会写入正式路线。第一个点为起点，最后一点为终点。
          </p>
        </div>
        <Button variant="secondary" disabled={loading || busy} onClick={() => void refresh()}>
          <RefreshCw size={16} aria-hidden="true" />
          {loading ? '正在读取…' : '刷新集合'}
        </Button>
      </div>

      {loadError ? (
        <p role="alert" className="text-sm font-bold text-tactical-danger">
          {loadError}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="text-sm font-bold text-tactical-green">
          {notice}
        </p>
      ) : null}

      {collections === null ? (
        <p className="text-sm leading-6 text-tactical-muted">
          {loading ? '正在读取采集集合…' : '尚未取得采集集合列表，请点「刷新集合」。'}
        </p>
      ) : collections.length === 0 ? (
        <p className="rounded-xl border border-dashed border-tactical-border p-3 text-sm leading-6 text-tactical-muted">
          还没有已上传的采集集合。请现场管理员用 App 扫码进入草稿采点，并确认集合状态为「已上传」。
        </p>
      ) : (
        <div className="grid min-w-0 gap-2">
          <label htmlFor="survey-collection-select" className="text-sm font-bold text-tactical-ink">
            选择采集集合
          </label>
          <select
            id="survey-collection-select"
            value={selectedId}
            disabled={disabled || busy}
            className="min-h-12 w-full min-w-0 rounded-lg border border-tactical-border bg-tactical-surface-2 px-3 text-tactical-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
            onChange={(event) => setSelectedId(event.target.value)}
          >
            <option value="">请选择一个采集集合</option>
            {collections.map((collection) => (
              <option key={collection.id} value={String(collection.id)}>
                {collectionLabel(collection)}
              </option>
            ))}
          </select>
          <div className="flex flex-wrap items-center gap-2">
            <Button disabled={disabled || busy || !selected} onClick={() => setConfirming(true)}>
              {busy ? '正在载入…' : '确认载入'}
            </Button>
            {selected ? <Badge tone="neutral">{selected.point_count} 个采集点</Badge> : null}
          </div>
          <p className="text-xs leading-5 text-tactical-muted">
            载入会替换现有路线与点标符号；同一稳定点位 ID 已标过的圆心会保留，载入后请逐一复核。
          </p>
        </div>
      )}

      <Dialog
        open={confirming}
        onOpenChange={setConfirming}
        title="确认把该采集集合载入正式路线？"
        description={
          selected
            ? `将载入「${selected.name?.trim() || `集合 ${selected.id}`}」的 ${selected.point_count} 个点，覆盖当前草稿路线并递增路线版本。已存在的同 ID 圆心会保留，请在载入后复核。`
            : '请选择一个采集集合。'
        }
        actions={
          <Button disabled={busy || !selected} onClick={() => void confirmLoad()}>
            {busy ? '正在载入…' : '确认载入'}
          </Button>
        }
      />
    </section>
  );
}
