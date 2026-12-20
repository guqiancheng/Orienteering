import { useEffect, useState } from 'react';
import { Download, Globe, Image as ImageIcon, RefreshCw, Undo2 } from 'lucide-react';
import { Badge, Button, Card, Dialog } from '../../shared/ui';
import {
  downloadEventArtifact,
  publishEvent,
  renderEventArtifacts,
  renderEventPosterWithHeatmap,
  unpublishEvent,
  isArtifactMockEnabled,
  type AdminEventDetail,
  type ArtifactName,
} from './adminApi';
import { useAdminFailure } from './useAdminFailure';
import { createArtifactZip } from './artifactZip';
import { ARTIFACT_LABELS, ARTIFACT_ORDER, formatTimestamp } from './view';

interface ArtifactPanelProps {
  event: AdminEventDetail;
  onChanged: () => void | Promise<void>;
}

type PendingAction = 'render' | 'publish' | 'unpublish';

export function ArtifactPanel({ event, onChanged }: ArtifactPanelProps) {
  const reportFailure = useAdminFailure();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirming, setConfirming] = useState<PendingAction | null>(null);
  const [joinQrUrl, setJoinQrUrl] = useState<string | null>(null);
  const [joinQrLoading, setJoinQrLoading] = useState(false);
  const [joinQrError, setJoinQrError] = useState('');
  const [includeTrackHeatmap, setIncludeTrackHeatmap] = useState(false);
  const mockEnabled = isArtifactMockEnabled();

  const artifacts = ARTIFACT_ORDER.flatMap((name) => {
    const descriptor = event.artifacts?.[name];
    return descriptor ? [descriptor] : [];
  });
  const downloadable = artifacts.filter((descriptor) => descriptor.status === 'READY');
  const isDraft = event.status === 'DRAFT';
  const isPublished = event.status === 'PUBLISHED';
  const outdated = event.artifact_revision !== event.course_revision;
  const imageMarkersIncomplete =
    event.map_mode === 'IMAGE'
      ? (event.checkpoints ?? []).filter((checkpoint) => !checkpoint.image_marker).length
      : 0;
  const imageUnboundCount =
    event.map_mode === 'IMAGE'
      ? (event.checkpoints ?? []).filter(
          (checkpoint) =>
            checkpoint.lng_gcj02 == null ||
            checkpoint.lat_gcj02 == null ||
            checkpoint.bound_survey_point_id == null,
        ).length
      : 0;
  const joinUrl = event.join_code ? `${window.location.origin}/join?code=${event.join_code}` : null;
  const joinQrDescriptor = event.artifacts?.['join_qr.png'];

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    setJoinQrUrl(null);
    setJoinQrError('');

    if (
      !isPublished ||
      !event.join_code ||
      !joinQrDescriptor ||
      joinQrDescriptor.status !== 'READY'
    ) {
      setJoinQrLoading(false);
      return () => {
        cancelled = true;
      };
    }

    setJoinQrLoading(true);
    void downloadEventArtifact(event.id, 'join_qr.png', joinQrDescriptor.download_url)
      .then(({ blob }) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setJoinQrUrl(objectUrl);
      })
      .catch((err: unknown) => {
        if (!cancelled) setJoinQrError(reportFailure(err));
      })
      .finally(() => {
        if (!cancelled) setJoinQrLoading(false);
      });

    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [
    event.id,
    event.join_code,
    event.artifact_revision,
    event.status,
    isPublished,
    joinQrDescriptor?.download_url,
    joinQrDescriptor?.status,
    reportFailure,
  ]);

  const runAction = async (action: PendingAction) => {
    setBusy(action);
    setError('');
    setNotice('');
    try {
      if (action === 'render') {
        const response = await renderEventArtifacts(event);
        setNotice(
          `已按路线版本 ${response.course_revision} 生成整套产物，产物版本 ${response.artifact_revision}。`,
        );
      } else if (action === 'publish') {
        const response = await publishEvent(event);
        setNotice(`赛事已发布，赛事码 ${response.join_code}。`);
      } else {
        await unpublishEvent(event);
        setNotice('已撤回发布，赛事回到草稿状态。');
      }
      await onChanged();
    } catch (err) {
      setError(reportFailure(err));
    } finally {
      setBusy('');
      setConfirming(null);
    }
  };

  const triggerBlobDownload = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    try {
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } finally {
      URL.revokeObjectURL(url);
    }
  };

  const triggerDownload = async (name: ArtifactName) => {
    const descriptor = event.artifacts?.[name];
    const { blob, filename } = await downloadEventArtifact(
      event.id,
      name,
      descriptor?.download_url,
    );
    triggerBlobDownload(blob, filename);
  };

  const download = async (name: ArtifactName) => {
    setBusy(`download:${name}`);
    setError('');
    setNotice('');
    try {
      await triggerDownload(name);
    } catch (err) {
      setError(reportFailure(err));
    } finally {
      setBusy('');
    }
  };

  const downloadPoster = async () => {
    setBusy('poster');
    setError('');
    setNotice('');
    try {
      const { blob, filename } = await renderEventPosterWithHeatmap(
        event.id,
        includeTrackHeatmap,
      );
      triggerBlobDownload(blob, filename);
      setNotice(
        includeTrackHeatmap
          ? '已生成并下载战报长图 PNG（含轨迹热力缩略图）。'
          : '已生成并下载战报长图 PNG。',
      );
    } catch (err) {
      setError(reportFailure(err));
    } finally {
      setBusy('');
    }
  };

  const downloadAll = async () => {
    if (busy !== '' || downloadable.length === 0) return;
    setBusy('download:all');
    setError('');
    setNotice(`正在打包全部产物（共 ${downloadable.length} 个）为 ZIP 压缩包…`);
    try {
      const bundle = await createArtifactZip({
        eventId: event.id,
        artifactRevision: event.artifact_revision,
        artifacts: downloadable.map((descriptor) => ({
          name: descriptor.name,
          downloadUrl: descriptor.download_url,
        })),
        fetchArtifact: (name, downloadUrl) =>
          downloadEventArtifact(event.id, name, downloadUrl),
      });
      // Only create the browser download after the complete ZIP is ready, so a
      // failed fetch never leaves an empty or partial file behind.
      triggerBlobDownload(bundle.blob, bundle.filename);
      setNotice(`打包完成：已下载 ${bundle.filename}（共 ${bundle.count} 个产物）。`);
    } catch (err) {
      const reason = reportFailure(err);
      setError(reason ? `打包下载失败：${reason}` : '打包下载失败，请稍后重试。');
      setNotice('');
    } finally {
      setBusy('');
    }
  };

  return (
    <Card className="grid gap-4" aria-labelledby="artifact-panel-title">
      <h2 id="artifact-panel-title" className="text-xl font-bold">
        产物与发布
      </h2>

      {mockEnabled ? (
        <p
          role="status"
          data-testid="artifact-mock-warning"
          className="rounded-lg border border-tactical-amber bg-tactical-surface-2 px-4 py-3 text-sm font-bold leading-6 text-tactical-amber"
        >
          已显式启用本地流程模拟：出图、发布、撤回和下载均不写入后台，文件仅为占位内容，刷新后不能代表真实持久状态。
          正式联调与验收请关闭 VITE_ENABLE_ARTIFACT_MOCK。
        </p>
      ) : (
        <p className="rounded-lg border border-tactical-border bg-tactical-surface-2 px-4 py-3 text-sm leading-6 text-tactical-muted">
          出图、发布、撤回与文件下载均连接真实后台。页面显示的版本、状态、赛事码和二维码以最近一次持久化查询结果为准。
        </p>
      )}

      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
        <span>
          路线版本 <strong className="tabular-nums">{event.course_revision}</strong>
        </span>
        <span>
          产物版本{' '}
          <strong className="tabular-nums">{event.artifact_revision ?? '未出图'}</strong>
        </span>
        {outdated ? (
          <Badge tone="warning">产物与当前路线版本不一致，发布前需重新出图</Badge>
        ) : (
          <Badge tone="success">产物与路线版本一致</Badge>
        )}
      </div>

      {error ? (
        <p
          role="alert"
          data-testid="artifact-action-error"
          className="text-sm font-bold text-tactical-danger"
        >
          {error}
        </p>
      ) : null}
      {notice ? (
        <p
          role="status"
          data-testid="artifact-action-notice"
          className="text-sm font-bold text-tactical-green"
        >
          {notice}
        </p>
      ) : null}

      {imageMarkersIncomplete > 0 ? (
        <p
          role="status"
          data-testid="image-markers-incomplete"
          className="rounded-lg border-2 border-tactical-amber bg-tactical-surface-2 p-3 text-sm leading-6 text-tactical-amber"
        >
          图片底图模式还有 {imageMarkersIncomplete}{' '}
          个点位未标圆心，生成产物已被拦截。请到图片编辑器逐个标注圆心后再出图。
        </p>
      ) : null}

      {imageMarkersIncomplete === 0 && imageUnboundCount > 0 ? (
        <p
          role="status"
          data-testid="image-unbound-warning"
          className="rounded-lg border-2 border-tactical-amber bg-tactical-surface-2 p-3 text-sm leading-6 text-tactical-amber"
        >
          图片底图模式还有 {imageUnboundCount} 个路线点位未绑定真实 GPS 坐标；出图与发布会被服务端拦截，请先到图片底图模式编辑器完成坐标绑定。
        </p>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {isDraft ? (
          <>
            <Button
              disabled={busy !== '' || imageMarkersIncomplete > 0}
              onClick={() => void runAction('render')}
            >
              <RefreshCw size={18} aria-hidden="true" />
              {busy === 'render' ? '正在出图…' : '生成整套产物'}
            </Button>
            <Button
              variant="secondary"
              disabled={busy !== '' || outdated}
              onClick={() => setConfirming('publish')}
            >
              <Globe size={18} aria-hidden="true" />
              发布赛事
            </Button>
          </>
        ) : null}
        {isPublished ? (
          <Button
            variant="secondary"
            disabled={busy !== ''}
            onClick={() => setConfirming('unpublish')}
          >
            <Undo2 size={18} aria-hidden="true" />
            撤回发布
          </Button>
        ) : null}
      </div>

      {event.join_code && isPublished ? (
        <div
          data-testid="published-entry"
          className="grid gap-3 rounded-lg border border-tactical-border bg-tactical-surface-2 p-4 text-sm leading-6"
        >
          <p>
            赛事码{' '}
            <strong data-testid="join-code" className="text-lg tracking-[0.2em]">
              {event.join_code}
            </strong>
          </p>
          <p className="break-all">本机网页参赛入口：{joinUrl}</p>
          <p>发布时间：{formatTimestamp(event.published_at)}</p>
          <p className="text-tactical-muted">
            二维码由后台按已发布赛事生成；选手用 Android App 扫描二维码或输入赛事码参赛。
          </p>
          {joinQrLoading ? <p role="status">正在加载赛事二维码…</p> : null}
          {joinQrError ? (
            <p role="alert" className="font-bold text-tactical-danger">
              二维码加载失败：{joinQrError}
            </p>
          ) : null}
          {joinQrUrl ? (
            <img
              data-testid="join-qr-image"
              src={joinQrUrl}
              alt={`赛事码 ${event.join_code} 的报名二维码`}
              width={240}
              height={240}
              className="h-60 w-60 rounded border border-tactical-border bg-white object-contain p-2"
            />
          ) : null}
        </div>
      ) : null}
      {event.join_code && isDraft ? (
        <p
          data-testid="unpublished-code"
          className="rounded-lg border border-tactical-amber bg-tactical-surface-2 p-4 text-sm leading-6 text-tactical-amber"
        >
          赛事已回到草稿状态，原赛事码 {event.join_code} 当前不可用于报名；重新发布后由后台恢复发布状态与二维码。
        </p>
      ) : null}

      <div
        data-testid="poster-panel"
        className="grid gap-3 rounded-lg border border-tactical-border bg-tactical-surface-2 p-4"
      >
        <div>
          <h3 className="text-base font-bold">战报长图</h3>
          <p className="mt-1 text-xs leading-5 text-tactical-muted">
            即时生成赛事摘要与排行榜 PNG（不写入 media/）；可勾选附带轨迹热力缩略图。
          </p>
        </div>
        <label htmlFor="poster-include-track-heatmap" className="flex cursor-pointer items-center gap-2 text-sm">
          <input
            id="poster-include-track-heatmap"
            data-testid="poster-include-heatmap"
            type="checkbox"
            checked={includeTrackHeatmap}
            disabled={busy !== ''}
            onChange={(eventTarget) => setIncludeTrackHeatmap(eventTarget.target.checked)}
            className="h-4 w-4 accent-[var(--tactical-accent,#10B981)]"
          />
          <span>战报长图含轨迹热力缩略图</span>
        </label>
        <div>
          <Button
            variant="secondary"
            data-testid="poster-generate"
            disabled={busy !== ''}
            onClick={() => void downloadPoster()}
          >
            <ImageIcon size={18} aria-hidden="true" />
            {busy === 'poster' ? '正在生成…' : '生成战报长图'}
          </Button>
        </div>
      </div>

      <div className="grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-base font-bold">产物下载</h3>
          <Button
            variant="secondary"
            data-testid="artifact-download-all"
            disabled={busy !== '' || downloadable.length === 0}
            title={
              downloadable.length === 0
                ? '暂无可下载的已生成产物'
                : '将全部已生成的可下载产物打包为单个 ZIP 压缩包并下载'
            }
            onClick={() => void downloadAll()}
          >
            <Download size={18} aria-hidden="true" />
            {busy === 'download:all' ? '正在打包…' : '一键下载全部'}
          </Button>
        </div>
        {artifacts.length === 0 ? (
          <p className="rounded-lg border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
            {event.artifact_revision != null && event.artifact_revision >= 1
              ? '暂无可下载产物文件'
              : '尚未生成产物。草稿赛事保存路线后，点击“生成整套产物”。'}
          </p>
        ) : (
          <ul className="grid gap-2">
            {artifacts.map((descriptor) => (
              <li
                key={descriptor.name}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-tactical-border bg-tactical-surface-2 p-3"
              >
                <div>
                  <p className="text-base font-bold">{ARTIFACT_LABELS[descriptor.name]}</p>
                  <p className="text-xs text-tactical-muted">
                    {descriptor.name} · 版本 {descriptor.revision} · 状态 {descriptor.status}
                  </p>
                </div>
                <Button
                  variant="secondary"
                  disabled={busy !== ''}
                  onClick={() => void download(descriptor.name)}
                >
                  <Download size={18} aria-hidden="true" />
                  {busy === `download:${descriptor.name}` ? '正在下载…' : '下载'}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <Dialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        title={confirming === 'unpublish' ? '确认撤回发布？' : '确认发布赛事？'}
        description={
          confirming === 'unpublish'
            ? '撤回后赛事回到草稿状态，赛事码与二维码失效；已有选手报名时无法撤回。'
            : '发布后会生成赛事码与二维码，路线与点位随之锁定；需要再改路线时须先撤回发布。'
        }
        actions={
          <Button disabled={busy !== ''} onClick={() => confirming && void runAction(confirming)}>
            {confirming === 'unpublish' ? '确认撤回' : '确认发布'}
          </Button>
        }
      />
    </Card>
  );
}
