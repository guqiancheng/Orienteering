import { useEffect, useState, type FormEvent } from 'react';
import { Button, Card, Field } from '../../shared/ui';
import { updateAdminEvent, type AdminEventDetail, type UpdateEventBody } from './adminApi';
import { useAdminFailure } from './useAdminFailure';

interface EventSettingsFormProps {
  event: AdminEventDetail;
  onSaved: () => void | Promise<void>;
}

interface DraftErrors {
  name?: string;
  gpsRadius?: string;
  adminPin?: string;
  maxRunners?: string;
}

export function EventSettingsForm({ event, onSaved }: EventSettingsFormProps) {
  const reportFailure = useAdminFailure();
  const [name, setName] = useState(event.name);
  const [gpsRadius, setGpsRadius] = useState(String(event.gps_radius_m));
  const [adminPin, setAdminPin] = useState('');
  const [maxRunners, setMaxRunners] = useState(String(event.max_runners));
  const [errors, setErrors] = useState<DraftErrors>({});
  const [failure, setFailure] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setName(event.name);
    setGpsRadius(String(event.gps_radius_m));
    setMaxRunners(String(event.max_runners));
    setAdminPin('');
    setErrors({});
  }, [event.id, event.name, event.gps_radius_m, event.max_runners]);

  const radius = Number(gpsRadius);
  const runners = Number(maxRunners);
  const trimmedName = name.trim();
  const dirty =
    trimmedName !== event.name ||
    radius !== event.gps_radius_m ||
    runners !== event.max_runners ||
    adminPin.length > 0;

  const onSubmit = async (submitEvent: FormEvent) => {
    submitEvent.preventDefault();
    const nextErrors: DraftErrors = {};
    if (!trimmedName) nextErrors.name = '请输入赛事名称。';
    else if (trimmedName.length > 200) nextErrors.name = '赛事名称不能超过 200 个字符。';
    if (!Number.isInteger(radius) || radius < 5 || radius > 100) {
      nextErrors.gpsRadius = 'GPS 容许误差半径需为 5 到 100 之间的整数（米）。';
    }
    if (adminPin && (adminPin.length < 4 || adminPin.length > 32)) {
      nextErrors.adminPin = '管理员 PIN 需为 4 到 32 个字符。';
    }
    if (!Number.isInteger(runners) || runners < 1 || runners > 50) {
      nextErrors.maxRunners = '参赛容量需为 1 到 50 之间的整数。';
    }

    setErrors(nextErrors);
    setFailure('');
    if (Object.keys(nextErrors).length > 0) return;

    const body: UpdateEventBody = {};
    if (trimmedName !== event.name) body.name = trimmedName;
    if (radius !== event.gps_radius_m) body.gps_radius_m = radius;
    if (runners !== event.max_runners) body.max_runners = runners;
    if (adminPin) body.admin_pin = adminPin;

    setSubmitting(true);
    try {
      await updateAdminEvent(event.id, body);
      await onSaved();
    } catch (err) {
      setFailure(reportFailure(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card className="grid gap-4" aria-labelledby="event-settings-title">
      <h2 id="event-settings-title" className="text-xl font-bold">
        赛事设置
      </h2>
      <p className="text-sm leading-6 text-tactical-muted">
        赛事名称会印在比赛地图上，修改后需要重新出图才能发布。
      </p>
      <form className="grid gap-4 md:grid-cols-2" onSubmit={onSubmit}>
        <Field
          id="edit-event-name"
          label="赛事名称"
          value={name}
          onChange={(inputEvent) => setName(inputEvent.target.value)}
          error={errors.name}
        />
        <Field
          id="edit-event-gps-radius"
          label="GPS 容许误差半径（米）"
          type="number"
          inputMode="numeric"
          min={5}
          max={100}
          value={gpsRadius}
          onChange={(inputEvent) => setGpsRadius(inputEvent.target.value)}
          error={errors.gpsRadius}
        />
        <Field
          id="edit-event-max-runners"
          label="参赛容量"
          type="number"
          inputMode="numeric"
          min={1}
          max={50}
          value={maxRunners}
          onChange={(inputEvent) => setMaxRunners(inputEvent.target.value)}
          error={errors.maxRunners}
        />
        <Field
          id="edit-event-admin-pin"
          label="App 管理员 PIN（留空表示不修改）"
          type="password"
          autoComplete="new-password"
          value={adminPin}
          onChange={(inputEvent) => setAdminPin(inputEvent.target.value)}
          error={errors.adminPin}
        />
        {failure ? (
          <p role="alert" className="text-sm font-bold text-tactical-danger md:col-span-2">
            {failure}
          </p>
        ) : null}
        <div className="md:col-span-2">
          <Button type="submit" disabled={!dirty || submitting}>
            {submitting ? '正在保存…' : '保存设置'}
          </Button>
        </div>
      </form>
    </Card>
  );
}
