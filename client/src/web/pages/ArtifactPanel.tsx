import { useState } from 'react';
import { Download, Globe, RefreshCw, Undo2 } from 'lucide-react';
import { Badge, Button, Card, Dialog } from '../../shared/ui';
import {
  downloadEventArtifact,
  publishEvent,
  renderEventArtifacts,
  unpublishEvent,
  type AdminEventDetail,
  type ArtifactName,
} from './adminApi';
import { useAdminFailure } from './useAdminFailure';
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

  const artifacts = ARTIFACT_ORDER.flatMap((name) => {
    const descriptor = event.artifacts?.[name];
    return descriptor ? [descriptor] : [];
  });
  const isDraft = event.status === 'DRAFT';
  const isPublished = event.status === 'PUBLISHED';
  const outdated = event.artifact_revision !== event.course_revision;
  const joinUrl = event.join_code ? `${window.location.origin}/join?code=${event.join_code}` : null;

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

  const download = async (name: ArtifactName) => {
    setBusy(`download:${name}`);
    setError('');
    try {
      const { blob, filename } = await downloadEventArtifact(event.id, name);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(reportFailure(err));
    } finally {
      setBusy('');
    }
  };

  return (
    <Card className="grid gap-4" aria-labelledby="artifact-panel-title">
      <h2 id="artifact-panel-title" className="text-xl font-bold">
        产物与发布
      </h2>

      <p className="rounded-lg bg-[#E7EEE8] px-4 py-3 text-sm leading-6">
        出图、发布、撤回与下载接口由 M2-2 提供，当前尚未合入。本区使用本地模拟：下载得到的是标注为占位的文件，
        不是可印制的真实产物。
      </p>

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
        <p role="alert" className="text-sm font-bold text-[#A22D25]">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="text-sm font-bold text-[#185B48]">
          {notice}
        </p>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {isDraft ? (
          <>
            <Button disabled={busy !== ''} onClick={() => void runAction('render')}>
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

      {event.join_code ? (
        <div className="grid gap-1 rounded-lg border border-[#C9D4CB] p-4 text-sm leading-6">
          <p>
            赛事码 <strong className="text-lg tracking-[0.2em]">{event.join_code}</strong>
          </p>
          <p className="break-all">参赛入口：{joinUrl}</p>
          <p>发布时间：{formatTimestamp(event.published_at)}</p>
          <p className="text-[#465F59]">选手用 Android App 扫描二维码或输入赛事码参赛。</p>
        </div>
      ) : null}

      <div className="grid gap-2">
        <h3 className="text-base font-bold">产物下载</h3>
        {artifacts.length === 0 ? (
          <p className="rounded-lg border border-dashed border-[#9AAA9F] p-4 text-sm leading-6 text-[#465F59]">
            尚未生成产物。草稿赛事保存路线后，点击“生成整套产物”。
          </p>
        ) : (
          <ul className="grid gap-2">
            {artifacts.map((descriptor) => (
              <li
                key={descriptor.name}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#C9D4CB] p-3"
              >
                <div>
                  <p className="text-base font-bold">{ARTIFACT_LABELS[descriptor.name]}</p>
                  <p className="text-xs text-[#465F59]">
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
