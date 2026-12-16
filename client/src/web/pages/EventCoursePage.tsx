import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Info, Save } from 'lucide-react';
import { Button, Card } from '../../shared/ui';
import type { CourseInput, CourseMetrics } from '../course-editor';
import { eventDetailPath, eventMapStudioPath } from '../routes';
import {
  clearImageDraftIntent,
  getAdminEvent,
  isDraftEventStatus,
  readImageDraftIntent,
  updateEventCourse,
  type AdminEventDetail,
} from './adminApi';
import { AdminLayout } from './AdminLayout';
import { checkpointsToCourseInput, courseCenter } from './courseInput';
import { useAdminFailure } from './useAdminFailure';
import { formatMeters } from './view';

// AMap and the picture editor live in separate chunks: an IMAGE-mode event
// never downloads the AMap editor, and an ONLINE event keeps the M2-4 flow.
const AmapCourseEditor = lazy(() =>
  import('../course-editor').then((module) => ({ default: module.CourseEditor })),
);
const ImageCourseEditor = lazy(() =>
  import('../image-editor').then((module) => ({ default: module.ImageCourseEditor })),
);

export function EventCourseHeaderActions({ event }: { event: AdminEventDetail }) {
  const navigate = useNavigate();
  return (
    <>
      {isDraftEventStatus(event.status) ? (
        <Button variant="secondary" onClick={() => navigate(eventMapStudioPath(event.id))}>
          Web 制图工作台
        </Button>
      ) : null}
      <Button variant="secondary" onClick={() => navigate(eventDetailPath(event.id))}>
        返回赛事详情
      </Button>
    </>
  );
}

export function EventCoursePage() {
  const { eventId } = useParams();
  const navigate = useNavigate();
  const reportFailure = useAdminFailure();
  const [event, setEvent] = useState<AdminEventDetail | null>(null);
  const [draft, setDraft] = useState<CourseInput>({ controls: [] });
  const [canSave, setCanSave] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [onlineOverride, setOnlineOverride] = useState(false);

  const numericId = Number(eventId);

  useEffect(() => {
    setOnlineOverride(false);
  }, [numericId]);

  const load = useCallback(async () => {
    if (!Number.isInteger(numericId) || numericId <= 0) {
      setEvent(null);
      setError('赛事编号无效。');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    try {
      setEvent(await getAdminEvent(numericId));
    } catch (err) {
      setEvent(null);
      setError(reportFailure(err));
    } finally {
      setLoading(false);
    }
  }, [numericId, reportFailure]);

  useEffect(() => {
    void load();
  }, [load]);

  const onEditorChange = useCallback((course: CourseInput, metrics: CourseMetrics) => {
    setDraft(course);
    setCanSave(metrics.canSave);
  }, []);

  const save = async () => {
    if (!event) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const response = await updateEventCourse(event.id, {
        start: draft.start ?? null,
        controls: draft.controls ?? [],
        finish: draft.finish ?? null,
      });
      setNotice(
        `已保存路线：${response.control_count} 个打卡点，总长 ${formatMeters(
          response.total_distance_m,
        )}，路线版本 ${response.course_revision}。`,
      );
      await load();
    } catch (err) {
      setError(reportFailure(err));
    } finally {
      setSaving(false);
    }
  };

  const isDraft = isDraftEventStatus(event?.status);
  const isImageMode = event?.map_mode === 'IMAGE';
  // An IMAGE choice made at creation stays pending until the base picture is
  // uploaded; do not let the AMap editor silently take over that draft.
  const pendingImageDraft =
    isDraft &&
    !isImageMode &&
    !onlineOverride &&
    event !== null &&
    readImageDraftIntent(event.id) !== null;

  return (
    <AdminLayout
      title={event ? `路线编辑 · ${event.name}` : '路线编辑'}
      description={
        isImageMode
          ? '在图片底图上标注每个点位的圆心、载入采集集合并配置分段距离样式。'
          : pendingImageDraft
            ? '创建时选择了图片制图：上传底图后进入图片编辑器。'
            : '按经过顺序放置起点、打卡点与终点，保存后路线版本递增。'
      }
      actions={event ? <EventCourseHeaderActions event={event} /> : null}
    >
      {loading ? <p className="text-sm leading-6 text-[#465F59]">正在加载赛事…</p> : null}
      {error ? (
        <p role="alert" className="text-sm font-bold text-[#A22D25]">
          {error}
        </p>
      ) : null}

      {event && !isDraft ? (
        <Card className="grid gap-3">
          <p className="text-sm leading-6">
            赛事已发布或已结束，路线已锁定，不能再修改点位。
          </p>
          <div>
            <Button variant="secondary" onClick={() => navigate(eventDetailPath(event.id))}>
              返回赛事详情
            </Button>
          </div>
        </Card>
      ) : null}

      {event && isDraft && pendingImageDraft ? (
        <Card className="grid gap-3" aria-labelledby="image-draft-guard-title">
          <h2 id="image-draft-guard-title" className="text-xl font-bold text-[#172E2A]">
            该赛事创建时选择了图片制图
          </h2>
          <p className="text-sm leading-6">
            尚未上传底图，图片编辑器暂不可用，本页也不会加载高德编辑器。请到赛事详情上传
            JPG/PNG 底图；上传后赛事切换为图片制图，再回到本页标注圆心。
          </p>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => navigate(eventDetailPath(event.id))}>
              返回赛事详情上传底图
            </Button>
            <Button
              variant="secondary"
              onClick={() => navigate(eventMapStudioPath(event.id))}
            >
              用 Web 制图工作台制作底图
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                clearImageDraftIntent(event.id);
                setOnlineOverride(true);
              }}
            >
              改用在线高德
            </Button>
          </div>
          <p className="text-xs leading-5 text-[#465F59]">
            「改用在线高德」会清除创建时的图片制图选择，之后按在线流程选点；仍可随时在详情页上传底图切换为图片制图。
          </p>
        </Card>
      ) : null}

      {event && isDraft && !pendingImageDraft ? (
        <div className="grid gap-6">
          {isImageMode ? (
            <Card className="grid gap-3">
              <div className="flex flex-wrap items-center gap-3">
                <Info size={18} aria-hidden="true" />
                <p className="text-sm leading-6">
                  当前路线版本 <strong className="tabular-nums">{event.course_revision}</strong>
                  。图片制图的圆心、分段样式与采集载入会在操作时立即保存并递增版本，无需再点“保存路线”。
                </p>
              </div>
              <p className="text-sm leading-6 text-[#744400]">
                图片模式不使用「保存路线」按钮：直接保存路线会清空圆心与采集点位 ID。请在本页标注或载入集合。
              </p>
            </Card>
          ) : (
            <Card className="grid gap-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm leading-6">
                  当前路线版本 <strong className="tabular-nums">{event.course_revision}</strong>
                  ，保存后需重新出图才能发布。
                </p>
                <Button disabled={!canSave || saving} onClick={() => void save()}>
                  <Save size={18} aria-hidden="true" />
                  {saving ? '正在保存…' : '保存路线'}
                </Button>
              </div>
              {!canSave ? (
                <p className="text-sm leading-6 text-[#744400]">
                  至少需要 1 个打卡点，且每个打卡点都要有唯一的两字符符号，才能保存。
                </p>
              ) : null}
              {notice ? (
                <p role="status" className="text-sm font-bold text-[#185B48]">
                  {notice}
                </p>
              ) : null}
            </Card>
          )}

          <Suspense
            fallback={
              <p role="status" className="text-sm leading-6 text-[#465F59]">
                正在加载路线编辑器…
              </p>
            }
          >
            {isImageMode ? (
              <ImageCourseEditor event={event} onChanged={load} />
            ) : (
              <AmapCourseEditor
                key={`${event.id}:${event.course_revision}`}
                initialCourse={checkpointsToCourseInput(event.checkpoints)}
                gpsRadiusM={event.gps_radius_m}
                defaultCenter={courseCenter(event.checkpoints)}
                onChange={onEditorChange}
              />
            )}
          </Suspense>
        </div>
      ) : null}
    </AdminLayout>
  );
}
