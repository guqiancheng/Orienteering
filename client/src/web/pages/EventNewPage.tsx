import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Field } from '../../shared/ui';
import { MotionGrid, MotionGridItem, SpotlightCard } from '../ui';
import { WEB_ROUTES, eventCoursePath, eventDetailPath } from '../paths';
import { createAdminEvent } from './adminApi';
import { AdminLayout } from './AdminLayout';
import { useAdminFailure } from './useAdminFailure';

interface DraftErrors {
  name?: string;
  gpsRadius?: string;
  adminPin?: string;
  maxRunners?: string;
}

type MapModeChoice = 'ONLINE' | 'IMAGE';

const MAP_MODE_OPTIONS: Array<{ value: MapModeChoice; label: string; hint: string }> = [
  {
    value: 'ONLINE',
    label: '在线高德',
    hint: '创建后直达高德地图选点页，选点即得坐标并自动连线；无需手机采集点。',
  },
  {
    value: 'IMAGE',
    label: '图片底图模式',
    hint: '创建后进入详情页，选择 A 纯净底图或 B 成品图并从本地或线上底图库导入。',
  },
];

export function EventNewPage() {
  const navigate = useNavigate();
  const reportFailure = useAdminFailure();
  const [name, setName] = useState('');
  const [gpsRadius, setGpsRadius] = useState('25');
  const [adminPin, setAdminPin] = useState('');
  const [maxRunners, setMaxRunners] = useState('50');
  const [mapMode, setMapMode] = useState<MapModeChoice>('ONLINE');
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
        map_mode: mapMode,
      });
      if (mapMode === 'ONLINE') {
        // ONLINE goes straight to AMap point picking; no detail stopover.
        navigate(eventCoursePath(created.id), { replace: true });
      } else {
        navigate(eventDetailPath(created.id), { replace: true });
      }
    } catch (err) {
      setFailure(reportFailure(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AdminLayout
      title="新建赛事"
      description="选择地图模式并创建草稿赛事；在线高德创建后直达高德选点页，图片底图模式进入详情页导入 A 纯净底图或 B 成品图。"
      backgroundVariant="compass"
    >
      <MotionGrid><MotionGridItem><SpotlightCard interactive={false} className="max-w-3xl p-6 sm:p-8">
        <form className="grid items-start gap-4 md:grid-cols-2" onSubmit={onSubmit}>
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
            onChange={(event) => setGpsRadius(event.target.value)}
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
            onChange={(event) => setMaxRunners(event.target.value)}
            error={errors.maxRunners}
            hint="单场最多 50 名选手。"
          />
          <fieldset className="grid gap-2 md:col-span-2">
            <legend className="text-sm font-bold text-tactical-ink">地图模式</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {MAP_MODE_OPTIONS.map((option) => (
                <label
                  key={option.value}
                  className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-tactical-focus ${
                    mapMode === option.value
                      ? 'border-tactical-accent bg-tactical-surface-2'
                      : 'border-[color:var(--ui-border)] bg-tactical-surface'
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
          {failure ? (
            <p role="alert" className="text-sm font-bold text-tactical-danger md:col-span-2">
              {failure}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2 md:col-span-2">
            <Button type="submit" disabled={submitting}>
              {submitting ? '正在创建…' : '创建草稿'}
            </Button>
            <Button variant="secondary" onClick={() => navigate(WEB_ROUTES.EVENTS)}>
              取消
            </Button>
          </div>
        </form>
      </SpotlightCard></MotionGridItem></MotionGrid>
    </AdminLayout>
  );
}
