import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Card, Field } from '../../shared/ui';
import { WEB_ROUTES, eventDetailPath } from '../routes';
import { createAdminEvent, saveImageDraftIntent } from './adminApi';
import { AdminLayout } from './AdminLayout';
import { useAdminFailure } from './useAdminFailure';

interface DraftErrors {
  name?: string;
  gpsRadius?: string;
  adminPin?: string;
  maxRunners?: string;
}

type MapModeChoice = 'ONLINE' | 'IMAGE';
type RenderModeChoice = 'BASE_MAP' | 'FINISHED_MAP';

const MAP_MODE_OPTIONS: Array<{ value: MapModeChoice; label: string; hint: string }> = [
  { value: 'ONLINE', label: '在线高德', hint: '用高德平面图或卫星图选点，沿用现有流程。' },
  {
    value: 'IMAGE',
    label: '图片制图',
    hint: '上传 JPG/PNG 底图，在图片上标圆心；网页全流程不加载高德。',
  },
];

const RENDER_MODE_OPTIONS: Array<{ value: RenderModeChoice; label: string; hint: string }> = [
  { value: 'BASE_MAP', label: '旧底图', hint: '系统在图片上绘制点圈、点号、连线与分段距离。' },
  { value: 'FINISHED_MAP', label: '成品图', hint: '保留原图绘制成果，只叠加分段距离字样与表格。' },
];

export function EventNewPage() {
  const navigate = useNavigate();
  const reportFailure = useAdminFailure();
  const [name, setName] = useState('');
  const [gpsRadius, setGpsRadius] = useState('25');
  const [adminPin, setAdminPin] = useState('');
  const [maxRunners, setMaxRunners] = useState('50');
  const [mapMode, setMapMode] = useState<MapModeChoice>('ONLINE');
  const [renderMode, setRenderMode] = useState<RenderModeChoice>('BASE_MAP');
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
      if (mapMode === 'IMAGE') {
        // The create contract has no map mode; keep the choice until the base
        // picture upload switches the event, even if the admin leaves first.
        saveImageDraftIntent(created.id, renderMode);
        navigate(`${eventDetailPath(created.id)}?map_mode=IMAGE&render_mode=${renderMode}`, {
          replace: true,
        });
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
      description="选择地图模式并创建草稿赛事；在线高德直接进入路线编辑器，图片制图先到详情上传底图。"
    >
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
          <fieldset className="grid gap-2">
            <legend className="text-sm font-bold text-[#172E2A]">地图模式</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {MAP_MODE_OPTIONS.map((option) => (
                <label
                  key={option.value}
                  className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 ${
                    mapMode === option.value
                      ? 'border-[#185B48] bg-[#F4F6EF]'
                      : 'border-[#9AAA9F] bg-white'
                  }`}
                >
                  <input
                    type="radio"
                    name="map-mode"
                    value={option.value}
                    checked={mapMode === option.value}
                    onChange={() => setMapMode(option.value)}
                    className="mt-1 h-4 w-4"
                  />
                  <span>
                    <span className="block text-sm font-bold text-[#172E2A]">{option.label}</span>
                    <span className="block text-xs leading-5 text-[#465F59]">{option.hint}</span>
                  </span>
                </label>
              ))}
            </div>
            {mapMode === 'IMAGE' ? (
              <fieldset className="mt-2 grid gap-2 rounded-lg border border-[#C9D4CB] p-3">
                <legend className="px-1 text-sm font-bold text-[#172E2A]">图片出图方式</legend>
                {RENDER_MODE_OPTIONS.map((option) => (
                  <label key={option.value} className="flex cursor-pointer items-start gap-3">
                    <input
                      type="radio"
                      name="render-mode"
                      value={option.value}
                      checked={renderMode === option.value}
                      onChange={() => setRenderMode(option.value)}
                      className="mt-1 h-4 w-4"
                    />
                    <span>
                      <span className="block text-sm font-bold text-[#172E2A]">{option.label}</span>
                      <span className="block text-xs leading-5 text-[#465F59]">{option.hint}</span>
                    </span>
                  </label>
                ))}
                <p className="text-xs leading-5 text-[#744400]">
                  创建后请到赛事详情上传底图。图片模式不使用高德，配齐全部点位圆心前无法出图。
                </p>
              </fieldset>
            ) : null}
          </fieldset>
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
