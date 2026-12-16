import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router-dom';
import {
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Crosshair,
  Image as ImageIcon,
  Layers,
  LogOut,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  Upload,
} from 'lucide-react';
import { apiClient } from '../../../shared/api';
import {
  INTERRUPTED_UPLOAD_NOTICE,
  SURVEY_MAX_NOTE_LENGTH,
  SURVEY_MAX_POINTS,
  createSurveyBatchId,
  createSurveyCollection,
  copySurveyCollection,
  deleteSurveyCollection,
  deleteSurveyPoint,
  getSharedSurveyCollectionsRepository,
  isSurveyCollectionEditable,
  normalizeSurveyServerKey,
  renameSurveyCollection,
  updateSurveyPointNote,
  type SurveyCollectionRecord,
  type SurveyCollectionState,
  type SurveyPointRecord,
  type SurveyReferenceImageRecord,
} from '../../../shared/storage/surveyStore';
import {
  applyLatestMutation,
  capturePointIntoLatest,
  createSurveyWriteLock,
  prepareSurveyCollections,
  selectOfflineSurveyCollections,
  recapturePointIntoLatest,
  setReferenceIntoLatest,
  type SurveyWriteOutcome,
} from '../../survey/surveyWriteFlow';
import {
  copySurveyReferenceFile,
  deleteSurveyReferenceFile,
  getSurveyReferenceWebPath,
} from '../../../shared/storage/surveyImages';
import { Badge, Button, Card, Dialog, Field } from '../../../shared/ui';
import { getCurrentFix } from '../../native/location';
import { MOBILE_ROUTES } from '../../routes';
import { pickSurveyReferenceImage } from '../../survey/pickReferenceImage';
import {
  sharedActiveSurveyUploads,
  uploadSurveyCollection,
  getSurveyUploadDestination,
  SURVEY_DESTINATION_BLOCKED,
  type SurveyUploadResult,
} from '../../survey/uploadSurvey';
import { parseEventIdParam } from './paths';
import { clearAdminSession, getSurveySessionDestination } from './session';
import { useAdminSession } from './useAdminSession';

type BadgeTone = 'neutral' | 'success' | 'warning' | 'danger';

const STATE_META: Record<SurveyCollectionState, { label: string; tone: BadgeTone }> = {
  local: { label: '未上传（本机保存）', tone: 'warning' },
  uploading: { label: '上传中', tone: 'neutral' },
  uploaded: { label: '已上传（只读）', tone: 'success' },
};

function formatCapturedAt(value: number | null): string {
  if (value === null) return '采集时间未知';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '采集时间未知';
  return date.toLocaleString('zh-CN', { hour12: false });
}

function mutationError(reason: string | undefined): string {
  switch (reason) {
    case 'locked':
      return '该采集集合已上传或正在上传，不能编辑。';
    case 'limit':
      return `单个采集集合最多 ${SURVEY_MAX_POINTS} 个点位。`;
    case 'invalid_name':
      return '集合名称不能为空。';
    case 'invalid_note':
      return `备注不能超过 ${SURVEY_MAX_NOTE_LENGTH} 个字符。`;
    case 'not_found':
      return '未找到该采集集合或点位，请刷新后重试。';
    default:
      return '操作未完成，请重试。';
  }
}

const PERSIST_ERROR_MESSAGE =
  '本机保存失败，请检查存储空间。当前修改尚未写入本机，请勿退出页面。';

export default function AdminSurveyPage() {
  const params = useParams();
  const navigate = useNavigate();
  const eventId = parseEventIdParam(params.eventId);
  const sessionState = useAdminSession(eventId, { allowExpired: true });
  const sessionExpired = sessionState.status === 'ready' && sessionState.expired;

  const repository = getSharedSurveyCollectionsRepository();
  const mountedRef = useRef(true);
  const loadedScopeRef = useRef<string | null>(null);

  const [collections, setCollections] = useState<SurveyCollectionRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [currentBatchId, setCurrentBatchId] = useState<string | null>(null);
  const [listOpen, setListOpen] = useState(false);

  const [captureBusy, setCaptureBusy] = useState(false);
  const [mediaBusy, setMediaBusy] = useState(false);
  // 定位采点与参考图/复制等长耗时操作共用写锁，避免重复触发。
  const writeBusy = captureBusy || mediaBusy;
  const [message, setMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [renameOpen, setRenameOpen] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [deleteCollectionOpen, setDeleteCollectionOpen] = useState(false);
  const [notePointId, setNotePointId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [deletePointId, setDeletePointId] = useState<string | null>(null);
  const [referenceViewOpen, setReferenceViewOpen] = useState(false);
  const [referenceWebPath, setReferenceWebPath] = useState<string | null>(null);
  const [authDialogOpen, setAuthDialogOpen] = useState(false);

  const session = sessionState.status === 'ready' ? sessionState.session : null;
  const serverKey = session?.serverKey ?? null;
  const legacyServerKey = serverKey?.startsWith('survey-url:')
    ? normalizeSurveyServerKey(session?.issuerBaseUrl)
    : null;
  const writeLock = useMemo(() => createSurveyWriteLock(), []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    return repository.subscribe((next) => {
      setCollections(next);
    });
  }, [repository]);

  const eventCollections = useMemo(
    () => selectOfflineSurveyCollections(collections, eventId, serverKey, legacyServerKey),
    [collections, eventId, serverKey, legacyServerKey],
  );
  const current =
    eventCollections.find((collection) => collection.batchId === currentBatchId) ??
    eventCollections[0] ??
    null;
  const editable = current ? isSurveyCollectionEditable(current) : false;
  const isUploadingCurrent = current !== null && current.state === 'uploading';
  const stateMeta = current ? STATE_META[current.state] : null;

  const loadCollections = useCallback(async () => {
    if (eventId === null) return;
    setLoading(true);
    setLoadError(null);
    try {
      const prepared = await prepareSurveyCollections({
        repository,
        eventId,
        serverKey,
        legacyServerKey,
        isUploadActive: (collection) => sharedActiveSurveyUploads.has(collection),
      });
      if (!mountedRef.current) return;
      setCollections(prepared.collections);
      setCurrentBatchId((previous) =>
        previous && prepared.eventCollections.some((collection) => collection.batchId === previous)
          ? previous
          : prepared.eventCollections[0]?.batchId ?? null,
      );
      if (prepared.hadInterrupted) setMessage(INTERRUPTED_UPLOAD_NOTICE);
    } catch (error) {
      if (!mountedRef.current) return;
      setLoadError(
        `读取本机采集集合失败：${error instanceof Error && error.message ? error.message : '未知错误'}。为避免覆盖已有数据，本次不写入任何内容，请重启 App 后重试。`,
      );
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [eventId, repository, serverKey, legacyServerKey]);

  const scopeKey = `${serverKey}\u0000${eventId ?? ''}`;
  useEffect(() => {
    if (sessionState.status !== 'ready' || eventId === null) return;
    if (loadedScopeRef.current === scopeKey) return;
    loadedScopeRef.current = scopeKey;
    void loadCollections();
  }, [eventId, loadCollections, scopeKey, sessionState.status]);

  useEffect(() => {
    let cancelled = false;
    const image = current?.referenceImage ?? null;
    if (!image) {
      setReferenceWebPath(null);
      return;
    }
    getSurveyReferenceWebPath(image.file)
      .then((path) => {
        if (!cancelled) setReferenceWebPath(path);
      })
      .catch(() => {
        if (!cancelled) setReferenceWebPath(null);
      });
    return () => {
      cancelled = true;
    };
  }, [current?.referenceImage]);

  const handleWriteOutcome = useCallback(
    (outcome: SurveyWriteOutcome, onOk: (saved: SurveyCollectionRecord[]) => void) => {
      if (outcome.status === 'ok') {
        onOk(outcome.collections);
        return;
      }
      if (outcome.status === 'persist_failed') {
        setActionError(PERSIST_ERROR_MESSAGE);
        return;
      }
      setActionError(mutationError(outcome.reason));
    },
    [],
  );

  const readFix = useCallback(async () => {
    setActionError(null);
    try {
      const fix = await getCurrentFix({ timeoutMs: 15_000, maxAgeMs: 10_000 });
      if (!fix) {
        setActionError(
          '未获取到可用定位。请到开阔处重试，并确认系统已允许本应用使用定位。',
        );
        return null;
      }
      return {
        lngWgs84: fix.lng,
        latWgs84: fix.lat,
        accuracyM: fix.accuracy,
        capturedAtDevice: Date.now(),
      };
    } catch {
      setActionError('读取定位失败，请检查系统定位开关后重试。');
      return null;
    }
  }, []);

  const capturePoint = async () => {
    if (!current || !editable || writeBusy) return;
    if (!writeLock.tryEnter()) return;
    const batchId = current.batchId;
    setCaptureBusy(true);
    try {
      const fix = await readFix();
      if (!fix) return;
      const outcome = await capturePointIntoLatest(repository, batchId, fix);
      handleWriteOutcome(outcome, (saved) => {
        const count =
          saved.find((collection) => collection.batchId === batchId)?.points.length ?? 0;
        setMessage(`已采集第 ${count} 个点位（全程保存在本机）。`);
      });
    } finally {
      setCaptureBusy(false);
      writeLock.leave();
    }
  };

  const recapturePoint = async (pointId: string) => {
    if (!current || !editable || writeBusy) return;
    if (!writeLock.tryEnter()) return;
    const batchId = current.batchId;
    setCaptureBusy(true);
    try {
      const fix = await readFix();
      if (!fix) return;
      const outcome = await recapturePointIntoLatest(repository, batchId, pointId, fix);
      handleWriteOutcome(outcome, () =>
        setMessage('已按当前位置重采该点位，点位编号保持不变。'),
      );
    } finally {
      setCaptureBusy(false);
      writeLock.leave();
    }
  };

  const openNote = (point: SurveyPointRecord) => {
    setNotePointId(point.clientPointId);
    setNoteDraft(point.note ?? '');
  };

  const saveNote = async () => {
    if (!current || !notePointId || writeBusy) return;
    const batchId = current.batchId;
    const pointId = notePointId;
    const outcome = await applyLatestMutation(repository, (latest) =>
      updateSurveyPointNote(latest, batchId, pointId, noteDraft),
    );
    handleWriteOutcome(outcome, () => {
      setNotePointId(null);
      setMessage('已保存点位备注。');
    });
  };

  const confirmDeletePoint = async () => {
    if (!current || !deletePointId || writeBusy) return;
    const batchId = current.batchId;
    const pointId = deletePointId;
    setDeletePointId(null);
    const outcome = await applyLatestMutation(repository, (latest) =>
      deleteSurveyPoint(latest, batchId, pointId),
    );
    handleWriteOutcome(outcome, () => setMessage('已删除该点位，剩余点位已重新编号。'));
  };

  const createNewCollection = async () => {
    if (eventId === null || writeBusy) return;
    setActionError(null);
    try {
      const created = await repository.update((latest) => {
        const res = createSurveyCollection(latest, eventId, { serverKey });
        return { collections: res.collections, persist: true, result: res.collection };
      });
      setCurrentBatchId(created.batchId);
      setListOpen(false);
      setMessage(`已新建 ${created.name}，可开始采集。`);
    } catch {
      setActionError(PERSIST_ERROR_MESSAGE);
    }
  };

  const renameCurrent = async () => {
    if (!current || writeBusy) return;
    const batchId = current.batchId;
    const outcome = await applyLatestMutation(repository, (latest) =>
      renameSurveyCollection(latest, batchId, renameDraft),
    );
    handleWriteOutcome(outcome, () => {
      setRenameOpen(false);
      setMessage('已更新采集集合名称。');
    });
  };

  const confirmDeleteCollection = async () => {
    if (!current || eventId === null || writeBusy) return;
    const batchId = current.batchId;
    setDeleteCollectionOpen(false);
    setActionError(null);
    try {
      type DeleteOutcome =
        | { ok: false; reason: string | undefined }
        | { ok: true; createdNew: boolean; nextBatchId: string };
      const outcome = await repository.update<DeleteOutcome>((latest) => {
        const deleted = deleteSurveyCollection(latest, batchId);
        if (!deleted.ok) {
          return {
            collections: latest,
            persist: false,
            result: { ok: false, reason: deleted.reason },
          };
        }
        const remaining = selectOfflineSurveyCollections(deleted.collections, eventId, serverKey, legacyServerKey);
        if (remaining.length === 0) {
          const created = createSurveyCollection(deleted.collections, eventId, { serverKey });
          return {
            collections: created.collections,
            persist: true,
            result: {
              ok: true,
              createdNew: true,
              nextBatchId: created.collection.batchId,
            },
          };
        }
        return {
          collections: deleted.collections,
          persist: true,
          result: {
            ok: true,
            createdNew: false,
            nextBatchId: remaining[0].batchId,
          },
        };
      });
      if (!outcome.ok) {
        setActionError(mutationError(outcome.reason));
        return;
      }
      setCurrentBatchId(outcome.nextBatchId);
      setMessage(
        outcome.createdNew
          ? '已删除该采集集合，并新建空集合。'
          : '已删除本机未上传的采集集合。',
      );
    } catch {
      setActionError(PERSIST_ERROR_MESSAGE);
    }
  };

  const copyCollection = async (source: SurveyCollectionRecord) => {
    if (writeBusy) return;
    if (!writeLock.tryEnter()) return;
    setMediaBusy(true);
    setActionError(null);
    let referenceImage: SurveyReferenceImageRecord | null = null;
    try {
      const copyBatchId = createSurveyBatchId();
      let warning: string | null = null;
      if (source.referenceImage) {
        try {
          const file = await copySurveyReferenceFile(source.referenceImage.file, copyBatchId);
          referenceImage = {
            file,
            mimeType: source.referenceImage.mimeType,
            addedAt: Date.now(),
          };
        } catch {
          warning = '参考图复制失败，新集合未附带参考图。';
        }
      }
      const created = await repository.update((latest) => {
        const copied = copySurveyCollection(latest, source.batchId, {
          batchId: copyBatchId,
          referenceImage,
        });
        if (!copied.collection) {
          return { collections: latest, persist: false, result: null };
        }
        return { collections: copied.collections, persist: true, result: copied.collection };
      });
      if (!created) {
        if (referenceImage) await deleteSurveyReferenceFile(referenceImage.file);
        setActionError(mutationError('not_found'));
        return;
      }
      setCurrentBatchId(created.batchId);
      setListOpen(false);
      setMessage(
        warning
          ? `已复制为新的本机集合。${warning}`
          : '已复制为新的本机集合（新的批次号），可继续采集或上传。',
      );
    } catch {
      if (referenceImage) await deleteSurveyReferenceFile(referenceImage.file);
      setActionError(PERSIST_ERROR_MESSAGE);
    } finally {
      setMediaBusy(false);
      writeLock.leave();
    }
  };

  const attachReference = async () => {
    if (!current || !editable || writeBusy) return;
    if (!writeLock.tryEnter()) return;
    const batchId = current.batchId;
    const previous = current.referenceImage;
    setMediaBusy(true);
    setActionError(null);
    try {
      const picked = await pickSurveyReferenceImage(batchId);
      if (!picked) return;
      const outcome = await setReferenceIntoLatest(repository, batchId, {
        file: picked.file,
        mimeType: picked.mimeType,
        addedAt: Date.now(),
      });
      if (outcome.status === 'ok') {
        if (previous) await deleteSurveyReferenceFile(previous.file);
        setMessage('已添加只读参考图。');
        return;
      }
      await deleteSurveyReferenceFile(picked.file);
      if (outcome.status === 'persist_failed') {
        setActionError(PERSIST_ERROR_MESSAGE);
      } else if (outcome.status === 'rejected') {
        setActionError(mutationError(outcome.reason));
      }
    } catch {
      setActionError('无法读取所选图片，请检查相册权限后重试。');
    } finally {
      setMediaBusy(false);
      writeLock.leave();
    }
  };

  const removeReference = async () => {
    if (!current || !editable || !current.referenceImage || writeBusy) return;
    const batchId = current.batchId;
    const file = current.referenceImage.file;
    const outcome = await setReferenceIntoLatest(repository, batchId, null);
    handleWriteOutcome(outcome, () => {
      void deleteSurveyReferenceFile(file);
      setMessage('已移除参考图。');
    });
  };

  const uploadCurrent = async () => {
    if (!current || current.state !== 'local' || writeBusy || writeLock.isBusy()) return;
    if (!session) return;
    setActionError(null);
    setMessage(null);
    let result: SurveyUploadResult;
    try {
      result = await uploadSurveyCollection({
        target: { eventId: current.eventId, serverKey: current.serverKey, batchId: current.batchId },
        session,
        repository,
      });
    } catch (error) {
      if (mountedRef.current) {
        setActionError(
          `上传过程异常：${error instanceof Error && error.message ? error.message : '未知错误'}。采集集合仍保存在本机。`,
        );
      }
      return;
    }
    if (!mountedRef.current) return;
    setCollections(result.collections);
    if (result.outcome === 'uploaded') {
      setMessage(result.message);
    } else {
      setActionError(result.message);
      if (result.outcome === 'auth_expired') setAuthDialogOpen(true);
    }
  };

  const logout = async () => {
    await clearAdminSession();
    navigate(MOBILE_ROUTES.ADMIN_LOGIN, { replace: true });
  };

  if (eventId === null) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-3 px-4">
        <p role="alert" className="text-base font-bold text-mobile-danger">
          赛事 ID 无效，无法进入离线采点。
        </p>
        <Button onClick={() => navigate(MOBILE_ROUTES.ADMIN_LOGIN, { replace: true })}>
          返回管理员登录
        </Button>
      </main>
    );
  }

  if (sessionState.status === 'loading') {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-4">
        <p className="text-base text-mobile-muted">正在检查管理员登录状态…</p>
      </main>
    );
  }

  if (sessionState.status === 'missing') {
    return <Navigate to={MOBILE_ROUTES.ADMIN_LOGIN} replace />;
  }

  const sessionOfflineOnly = !getSurveySessionDestination(sessionState.session, apiClient.getBaseUrl());
  const collectionOfflineOnly = current !== null && !getSurveyUploadDestination(sessionState.session, current);

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-mobile-bg px-4 pb-10 pt-6 text-mobile-ink">
      <header className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex items-center gap-1 text-xs font-semibold tracking-wide text-mobile-muted">
            <ShieldCheck size={14} aria-hidden="true" />
            现场管理员 · 赛事 #{sessionState.session.eventId}
          </p>
          <p className="mt-1 truncate text-sm font-bold leading-tight">
            {sessionState.session.eventName ?? `赛事 #${sessionState.session.eventId}`}
          </p>
        </div>
        <Button
          variant="secondary"
          className="h-12 px-3"
          onClick={() => void logout()}
          aria-label="退出管理员模式"
        >
          <LogOut size={18} aria-hidden="true" />
          退出
        </Button>
      </header>

      <div>
        <p className="text-sm font-semibold text-mobile-primary">草稿采点 · 离线模式</p>
        <h1 className="mt-1 text-2xl font-bold leading-tight">离线采集点位</h1>
        <p className="mt-2 text-base leading-6 text-mobile-muted">
          点位与参考图只保存在本机，不会自动联网。需要提交时手动点击上传；服务器确认回执后集合锁定为只读。
        </p>
      </div>

      {sessionOfflineOnly ? (
        <div className="rounded-xl border border-mobile-warning-border bg-mobile-warning-surface p-3 text-sm leading-5 text-mobile-warning">
          <p className="flex items-center gap-2 font-bold">
            <TriangleAlert size={18} aria-hidden="true" />
            {sessionExpired ? '登录已过期' : '当前会话仅可离线采点'}
          </p>
          <p className="mt-1">
            {sessionExpired
              ? '过期只影响上传。点位仍可离线采集、修改和查看。请连接原服务器并重新登录。'
              : SURVEY_DESTINATION_BLOCKED}
          </p>
          <Button
            className="mt-2 w-full"
            variant="secondary"
            onClick={() => navigate(MOBILE_ROUTES.ADMIN_LOGIN)}
          >
            重新登录后上传
          </Button>
        </div>
      ) : null}

      {message ? (
        <p
          role="status"
          className="rounded-xl border border-mobile-success-border bg-mobile-success-surface p-3 text-sm leading-5 text-mobile-success-ink"
        >
          {message}
        </p>
      ) : null}
      {actionError ? (
        <p
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-mobile-danger-border bg-mobile-danger-surface p-3 text-sm leading-5 text-mobile-danger-ink"
        >
          <TriangleAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>{actionError}</span>
        </p>
      ) : null}

      {loading ? (
        <Card className="p-4">
          <p className="text-base text-mobile-muted">正在读取本机采集集合…</p>
        </Card>
      ) : loadError ? (
        <Card className="p-4">
          <p role="alert" className="text-base font-bold text-mobile-danger">
            {loadError}
          </p>
          <Button className="mt-3 w-full" variant="secondary" onClick={() => void loadCollections()}>
            <RefreshCw size={18} aria-hidden="true" />
            重新读取
          </Button>
        </Card>
      ) : (
        <>
          <Card className="overflow-hidden p-0">
            <button
              type="button"
              className="flex w-full items-center justify-between gap-2 p-3 text-left"
              aria-expanded={listOpen}
              onClick={() => setListOpen((open) => !open)}
            >
              <span className="flex min-w-0 items-center gap-2">
                <Layers size={20} className="shrink-0 text-mobile-primary" aria-hidden="true" />
                <span className="min-w-0">
                  <span className="block text-xs font-semibold tracking-wide text-mobile-muted">
                    采集集合
                  </span>
                  <span className="block truncate text-base font-bold">
                    {current ? current.name : '暂无集合'}
                  </span>
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-2">
                {stateMeta ? <Badge tone={stateMeta.tone}>{stateMeta.label}</Badge> : null}
                <span className="text-xs text-mobile-muted">
                  {current ? `${current.points.length} 点` : '0 点'}
                </span>
                {listOpen ? (
                  <ChevronUp size={18} aria-hidden="true" />
                ) : (
                  <ChevronDown size={18} aria-hidden="true" />
                )}
              </span>
            </button>

            {listOpen ? (
              <div className="border-t border-mobile-divider">
                <ul className="divide-y divide-mobile-divider">
                  {eventCollections.map((collection) => {
                    const meta = STATE_META[collection.state];
                    return (
                      <li key={collection.batchId} className="flex items-center gap-2 px-3 py-2">
                        <button
                          type="button"
                          className="min-w-0 flex-1 text-left"
                          aria-current={collection.batchId === current?.batchId ? 'true' : undefined}
                          onClick={() => {
                            setCurrentBatchId(collection.batchId);
                            setListOpen(false);
                            setActionError(null);
                          }}
                        >
                          <span className="block truncate text-sm font-bold">{collection.name}</span>
                          <span className="mt-0.5 block text-xs text-mobile-muted">
                            {meta.label} · {collection.points.length} 个点位
                          </span>
                        </button>
                        {collection.state === 'uploaded' ? (
                          <Button
                            variant="secondary"
                            className="h-11 px-3"
                            aria-label={`复制 ${collection.name} 为新集合`}
                            disabled={writeBusy}
                            onClick={() => void copyCollection(collection)}
                          >
                            <Copy size={16} aria-hidden="true" />
                            复制
                          </Button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
                <div className="p-3">
                  <Button
                    variant="secondary"
                    className="w-full"
                    disabled={writeBusy}
                    onClick={() => void createNewCollection()}
                  >
                    <Plus size={18} aria-hidden="true" />
                    新建采集集合
                  </Button>
                </div>
              </div>
            ) : null}
          </Card>

          {current ? (
            <>
              <Card className="grid gap-3 p-4">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-xs font-semibold tracking-wide text-mobile-muted">
                      当前集合
                    </p>
                    <h2 className="mt-0.5 break-words text-xl font-bold leading-tight">
                      {current.name}
                    </h2>
                    <p className="mt-1 break-all text-xs text-mobile-muted">
                      批次号 {current.batchId}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-col gap-1.5">
                    {editable ? (
                      <>
                        <Button
                          variant="secondary"
                          className="h-11 px-3"
                          disabled={writeBusy}
                          onClick={() => {
                            setRenameDraft(current.name);
                            setRenameOpen(true);
                          }}
                        >
                          <Pencil size={16} aria-hidden="true" />
                          改名
                        </Button>
                        <Button
                          variant="secondary"
                          className="h-11 px-3"
                          disabled={writeBusy}
                          onClick={() => setDeleteCollectionOpen(true)}
                        >
                          <Trash2 size={16} aria-hidden="true" />
                          删除
                        </Button>
                      </>
                    ) : (
                      <Button
                        variant="secondary"
                        className="h-11 px-3"
                        disabled={writeBusy}
                        onClick={() => void copyCollection(current)}
                      >
                        <Copy size={16} aria-hidden="true" />
                        复制为新集合
                      </Button>
                    )}
                  </div>
                </div>

                {current.receipt ? (
                  <div className="rounded-lg border border-mobile-success-border bg-mobile-success-surface p-3 text-xs leading-5 text-mobile-success-ink">
                    <p className="flex items-center gap-1 font-bold">
                      <CheckCircle2 size={14} aria-hidden="true" />
                      服务器回执
                    </p>
                    <p className="mt-1 break-all">
                      集合 #{current.receipt.collectionId} · {current.receipt.pointCount} 个点位 ·
                      摘要 {current.receipt.contentSha256.slice(0, 12) || '—'}
                    </p>
                    <p className="mt-0.5">
                      确认时间 {formatCapturedAt(current.receipt.uploadedAt)}
                      {current.receipt.deduplicated ? ' · 该批次已去重' : ''}
                    </p>
                  </div>
                ) : null}

                {current.lastError ? (
                  <p className="rounded-lg bg-mobile-warning-surface p-3 text-xs leading-5 text-mobile-warning">
                    {current.lastError}
                  </p>
                ) : null}

                <div>
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-bold">只读参考图（可选）</p>
                    {editable ? (
                      <div className="flex gap-1.5">
                        <Button
                          variant="secondary"
                          className="h-11 px-3"
                          disabled={writeBusy}
                          onClick={() => void attachReference()}
                        >
                          <Camera size={16} aria-hidden="true" />
                          {current.referenceImage ? '更换' : '添加'}
                        </Button>
                        {current.referenceImage ? (
                          <Button
                            variant="secondary"
                            className="h-11 px-3"
                            disabled={writeBusy}
                            onClick={() => void removeReference()}
                          >
                            移除
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  {current.referenceImage ? (
                    <button
                      type="button"
                      className="mt-2 block w-full overflow-hidden rounded-lg border border-mobile-divider bg-mobile-surface-2"
                      onClick={() => setReferenceViewOpen(true)}
                      aria-label="查看参考图大图"
                    >
                      {referenceWebPath ? (
                        <img
                          src={referenceWebPath}
                          alt="采集集合参考图"
                          className="max-h-48 w-full object-contain"
                        />
                      ) : (
                        <span className="flex h-24 items-center justify-center gap-2 text-sm text-mobile-muted">
                          <ImageIcon size={18} aria-hidden="true" />
                          参考图已保存，正在读取…
                        </span>
                      )}
                    </button>
                  ) : (
                    <p className="mt-1 text-xs leading-5 text-mobile-muted">
                      未添加参考图。可从相册选择一张图片作为只读对照，不会被上传。
                    </p>
                  )}
                </div>
              </Card>

              <Card className="grid gap-3 p-4">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <p className="text-sm font-bold">点位列表</p>
                    <p className="mt-0.5 text-xs text-mobile-muted">
                      {current.points.length}/{SURVEY_MAX_POINTS} 个点位 · 仅保存 WGS84
                    </p>
                  </div>
                  {editable ? (
                    <Button
                      className="h-12 px-4"
                      onClick={() => void capturePoint()}
                      disabled={writeBusy}
                    >
                      <Crosshair size={18} aria-hidden="true" />
                      {captureBusy ? '定位中…' : '采集当前点'}
                    </Button>
                  ) : null}
                </div>

                {current.points.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-mobile-divider p-4 text-sm leading-6 text-mobile-muted">
                    尚未采集点位。到达实地点位后点击「采集当前点」，等待定位稳定再保存。
                  </p>
                ) : (
                  <ol className="grid gap-2">
                    {[...current.points]
                      .sort((a, b) => b.seq - a.seq)
                      .map((point) => (
                        <li
                          key={point.clientPointId}
                          className="rounded-lg border border-mobile-divider p-3"
                        >
                          <div className="min-w-0">
                            <p className="text-sm font-bold">点位 {point.seq}</p>
                            <p className="mt-0.5 break-all text-xs text-mobile-muted">
                              {point.latWgs84.toFixed(6)}, {point.lngWgs84.toFixed(6)}
                            </p>
                            <p className="mt-0.5 text-xs text-mobile-muted">
                              精度{' '}
                              {point.accuracyM === null
                                ? '未知'
                                : `${point.accuracyM.toFixed(1)} m`}{' '}
                              · {formatCapturedAt(point.capturedAtDevice)}
                            </p>
                            {point.note ? (
                              <p className="mt-1 break-words text-sm leading-5">
                                备注：{point.note}
                              </p>
                            ) : null}
                          </div>
                          {editable ? (
                            <div className="mt-2 grid grid-cols-3 gap-2">
                              <Button
                                variant="secondary"
                                className="h-11 px-2 text-xs"
                                disabled={writeBusy}
                                onClick={() => void recapturePoint(point.clientPointId)}
                              >
                                <Crosshair size={14} aria-hidden="true" />
                                重采
                              </Button>
                              <Button
                                variant="secondary"
                                className="h-11 px-2 text-xs"
                                disabled={writeBusy}
                                onClick={() => openNote(point)}
                              >
                                <Pencil size={14} aria-hidden="true" />
                                备注
                              </Button>
                              <Button
                                variant="secondary"
                                className="h-11 px-2 text-xs"
                                disabled={writeBusy}
                                onClick={() => setDeletePointId(point.clientPointId)}
                              >
                                <Trash2 size={14} aria-hidden="true" />
                                删除
                              </Button>
                            </div>
                          ) : null}
                        </li>
                      ))}
                  </ol>
                )}

                {current.state === 'uploaded' ? (
                  <p className="rounded-lg bg-mobile-success-surface p-3 text-sm leading-5 text-mobile-success-ink">
                    已上传集合为只读。如需调整点位或备注，请复制为新集合后编辑并重新上传。
                  </p>
                ) : (
                  <>
                    <Button
                      className="w-full"
                      onClick={() => void uploadCurrent()}
                      disabled={
                        writeBusy ||
                        collectionOfflineOnly ||
                        isUploadingCurrent ||
                        current.points.length === 0
                      }
                    >
                      <Upload size={18} aria-hidden="true" />
                      {isUploadingCurrent
                        ? '正在上传…'
                        : collectionOfflineOnly
                          ? '当前不可上传'
                          : '上传本集合（需服务器可达）'}
                    </Button>
                    <p className="text-xs leading-5 text-mobile-muted">
                      {isUploadingCurrent
                        ? '正在上传，期间暂不能编辑集合或点位。失败时全部点位仍保留在本机。'
                        : collectionOfflineOnly
                          ? sessionOfflineOnly
                            ? '请核对服务器地址和登录状态。点位仍完整保存在本机。'
                            : '此集合的服务器归属无法确认，仅可在本机使用。'
                          : '上传失败（无网、地址错误或会话过期）时，全部点位仍保留在本机；重试沿用同一批次号，不会重复建点。'}
                    </p>
                  </>
                )}
              </Card>
            </>
          ) : null}
        </>
      )}

      <Dialog
        open={renameOpen}
        onOpenChange={setRenameOpen}
        title="重命名采集集合"
        description="名称仅保存在本机，上传时一并提交给服务器。"
        actions={
          <Button onClick={() => void renameCurrent()} disabled={writeBusy || !renameDraft.trim()}>
            保存名称
          </Button>
        }
      >
        <Field
          id="survey-collection-name"
          label="集合名称"
          value={renameDraft}
          onChange={(event) => setRenameDraft(event.target.value.slice(0, 100))}
          maxLength={100}
        />
      </Dialog>

      <Dialog
        open={deleteCollectionOpen}
        onOpenChange={setDeleteCollectionOpen}
        title="删除采集集合"
        description={
          current
            ? `将删除「${current.name}」及其 ${current.points.length} 个点位，仅影响本机未上传数据，无法撤销。`
            : '仅可删除未上传的采集集合。'
        }
        actions={
          <Button
            variant="danger"
            disabled={writeBusy}
            onClick={() => void confirmDeleteCollection()}
          >
            删除集合
          </Button>
        }
      />

      <Dialog
        open={notePointId !== null}
        onOpenChange={(open) => {
          if (!open) setNotePointId(null);
        }}
        title="点位备注"
        description="备注随点位一起上传，最多 500 个字符。"
        actions={
          <Button onClick={() => void saveNote()} disabled={writeBusy}>
            保存备注
          </Button>
        }
      >
        <textarea
          className="w-full rounded-lg border border-mobile-border p-3 text-base"
          rows={4}
          maxLength={SURVEY_MAX_NOTE_LENGTH}
          value={noteDraft}
          onChange={(event) => setNoteDraft(event.target.value.slice(0, SURVEY_MAX_NOTE_LENGTH))}
          aria-label="点位备注"
        />
      </Dialog>

      <Dialog
        open={deletePointId !== null}
        onOpenChange={(open) => {
          if (!open) setDeletePointId(null);
        }}
        title="删除点位"
        description="删除后剩余点位会重新编号，仅影响本机未上传数据。"
        actions={
          <Button
            variant="danger"
            disabled={writeBusy}
            onClick={() => void confirmDeletePoint()}
          >
            删除点位
          </Button>
        }
      />

      <Dialog
        open={referenceViewOpen}
        onOpenChange={setReferenceViewOpen}
        title="只读参考图"
        description="参考图仅用于本机对照，不会上传，也不能在图上标注。"
        cancelLabel="关闭"
      >
        {referenceWebPath ? (
          <img
            src={referenceWebPath}
            alt="采集集合参考图大图"
            className="max-h-[60vh] w-full rounded-lg object-contain"
          />
        ) : (
          <p className="text-sm text-mobile-muted">参考图暂时无法显示。</p>
        )}
      </Dialog>

      <Dialog
        open={authDialogOpen}
        onOpenChange={setAuthDialogOpen}
        title="登录已过期"
        description="采集集合仍完整保存在本机。请重新用数字赛事 ID 和 PIN 登录，再回到本页继续上传。"
        actions={
          <Button
            onClick={() => {
              setAuthDialogOpen(false);
              void logout();
            }}
          >
            重新登录
          </Button>
        }
      />
    </main>
  );
}
