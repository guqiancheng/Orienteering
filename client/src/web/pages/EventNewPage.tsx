import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Card, Field } from '../../shared/ui';
import { WEB_ROUTES, eventDetailPath } from '../routes';
import { createAdminEvent } from './adminApi';
import { AdminLayout } from './AdminLayout';
import { useAdminFailure } from './useAdminFailure';

interface DraftErrors {
  name?: string;
  gpsRadius?: string;
  adminPin?: string;
  maxRunners?: string;
}

export function EventNewPage() {
  const navigate = useNavigate();
  const reportFailure = useAdminFailure();
  const [name, setName] = useState('');
  const [gpsRadius, setGpsRadius] = useState('25');
  const [adminPin, setAdminPin] = useState('');
  const [maxRunners, setMaxRunners] = useState('50');
  const [errors, setErrors] = useState<DraftErrors>({});
  const [failure, setFailure] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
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
    if (Object.keys(nextErrors).length > 0) return;

    setSubmitting(true);
    try {
      const created = await createAdminEvent({
        name: trimmedName,
        gps_radius_m: radius,
        admin_pin: adminPin,
        max_runners: runners,
      });
      navigate(eventDetailPath(created.id), { replace: true });
    } catch (err) {
      setFailure(reportFailure(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AdminLayout title="新建赛事" description="创建草稿赛事后即可进入路线编辑器选点。">
      <Card className="max-w-xl">
        <form className="grid gap-4" onSubmit={onSubmit}>
          <Field
            id="event-name"
            label="赛事名称"
            value={name}
            onChange={(event) => setName(event.target.value)}
            error={errors.name}
            hint="会印在比赛地图标题上。"
          />
          <Field
            id="event-gps-radius"
            label="GPS 容许误差半径（米）"
            type="number"
            inputMode="numeric"
            min={5}
            max={100}
            value={gpsRadius}
            onChange={(event) => setGpsRadius(event.target.value)}
            error={errors.gpsRadius}
            hint="百米定向常用 15–20 m，中距离常用 30–50 m。"
          />
          <Field
            id="event-admin-pin"
            label="App 管理员 PIN"
            type="password"
            autoComplete="new-password"
            value={adminPin}
            onChange={(event) => setAdminPin(event.target.value)}
            error={errors.adminPin}
            hint="现场工作人员在 App 内进入赛事管理模式时使用，4–32 个字符。"
          />
          <Field
            id="event-max-runners"
            label="参赛容量"
            type="number"
            inputMode="numeric"
            min={1}
            max={50}
            value={maxRunners}
            onChange={(event) => setMaxRunners(event.target.value)}
            error={errors.maxRunners}
            hint="单场最多 50 名选手。"
          />
          {failure ? (
            <p role="alert" className="text-sm font-bold text-[#A22D25]">
              {failure}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={submitting}>
              {submitting ? '正在创建…' : '创建草稿'}
            </Button>
            <Button variant="secondary" onClick={() => navigate(WEB_ROUTES.EVENTS)}>
              取消
            </Button>
          </div>
        </form>
      </Card>
    </AdminLayout>
  );
}
