import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Save } from 'lucide-react';
import { Button, Card } from '../../shared/ui';
import { CourseEditor, type CourseInput, type CourseMetrics } from '../course-editor';
import { eventDetailPath } from '../routes';
import { getAdminEvent, updateEventCourse, type AdminEventDetail } from './adminApi';
import { AdminLayout } from './AdminLayout';
import { checkpointsToCourseInput, courseCenter } from './courseInput';
import { useAdminFailure } from './useAdminFailure';
import { formatMeters } from './view';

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

  const numericId = Number(eventId);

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

  const isDraft = event?.status === 'DRAFT';

  return (
    <AdminLayout
      title={event ? `路线编辑 · ${event.name}` : '路线编辑'}
      description="按经过顺序放置起点、打卡点与终点，保存后路线版本递增。"
      actions={
        event ? (
          <Button variant="secondary" onClick={() => navigate(eventDetailPath(event.id))}>
            返回赛事详情
          </Button>
        ) : null
      }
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

      {event && isDraft ? (
        <div className="grid gap-6">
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

          <CourseEditor
            key={`${event.id}:${event.course_revision}`}
            initialCourse={checkpointsToCourseInput(event.checkpoints)}
            gpsRadiusM={event.gps_radius_m}
            defaultCenter={courseCenter(event.checkpoints)}
            onChange={onEditorChange}
          />
        </div>
      ) : null}
    </AdminLayout>
  );
}
