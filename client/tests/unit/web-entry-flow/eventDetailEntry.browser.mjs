import { chromium, expect } from '@playwright/test';

// Start an isolated Web preview before running this script.
const baseUrl = process.env.EVENT_DETAIL_URL ?? 'http://127.0.0.1:15515';
const eventId = 1;
const eventName = '入口回归赛事';
const routePath = `/events/${eventId}`;
const screenshotPath = process.env.EVENT_DETAIL_SCREENSHOT;
const event = {
  id: eventId,
  name: eventName,
  gps_radius_m: 30,
  total_distance_m: null,
  course_revision: 2,
  artifacts: {},
  state_version: 1,
  max_runners: 100,
  registered_count: 0,
  registration_cancelled_count: 0,
  occupied_count: 0,
  created_at: 1700000000,
  checkpoints: [],
};
const artifactCases = [
  { mapMode: 'ONLINE', status: 'DRAFT', revision: null, label: '尚未出图' },
  { mapMode: 'IMAGE', status: 'DRAFT', revision: 1, label: '需重新出图' },
  ...['ONLINE', 'IMAGE'].flatMap((mapMode) =>
    ['PUBLISHED', 'ENDED'].map((status) => ({
      mapMode, status, revision: event.course_revision, label: '已出图且与路线版本一致',
    })),
  ),
];

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    localStorage.setItem('orienteering.admin.token.v1', 'detail-regression-token');
  });

  for (const { mapMode, status, revision, label } of artifactCases) {
    const hasUnknownTimes = mapMode === 'IMAGE' && status === 'PUBLISHED';
    const entries = hasUnknownTimes ? [
      { id: '1.1', kind: 'punch', occurred_at: null, bib: '01', player_name: '选手甲',
        group: null, checkpoint_seq: 3, elapsed_ms: 120000, status: null },
      { id: '3.1', kind: 'appeal', occurred_at: null, bib: '02', player_name: '选手乙',
        group: null, checkpoint_seq: null, elapsed_ms: null, status: 'pending_review' },
    ] : [];
    const finishes = Array.from({ length: 8 }, (_, index) => ({
      id: `2.${index}`, kind: 'finish', occurred_at: 1700000000000 - index,
      bib: String(index + 10), player_name: '完赛选手',
      group: null, checkpoint_seq: null, elapsed_ms: 180000, status: null,
    }));
    let feedRequests = 0;
    let telemetryUnavailable = false;
    const mockApi = async (route) => {
      const { pathname: path, searchParams } = new URL(route.request().url());
      if (path === `/api/v1/admin/events/${eventId}`) {
        await route.fulfill({
          json: { ...event, map_mode: mapMode, status, artifact_revision: revision },
        });
      } else if (path.endsWith('/telemetry/feed')) {
        const punchOnly = searchParams.get('kind') === 'punch';
        if (!punchOnly) feedRequests++;
        if (telemetryUnavailable) {
          await route.fulfill({ status: 503, json: { code: 'UNAVAILABLE', message: 'Retry' } });
        } else {
          // The unfiltered first page is already full when the new punch arrives.
          const pageEntries = punchOnly
            ? entries.filter((entry) => entry.kind === 'punch')
            : hasUnknownTimes ? [...finishes.slice(0, 7), entries[1]] : [];
          await route.fulfill({ json: { entries: pageEntries, next_cursor: null } });
        }
      } else if (path.endsWith('/telemetry/summary')) {
        await route.fulfill({ json: {
          active_runners: 0, total_runners: 0, finished_runners: 0, finish_rate: 0,
          fastest_pace_sec_per_km: null, leader_bib: null,
          recent_10m_delta: { punches: hasUnknownTimes ? null : 0, finishes: hasUnknownTimes ? 2 : 0 }, pending_appeals_count: 0,
        } });
      } else {
        await route.abort();
      }
    };
    await page.route('**/api/v1/**', mockApi);
    try {
      await page.goto(new URL(routePath, baseUrl).href);
      await expect(page.getByRole('heading', { name: eventName, exact: true }).first()).toBeVisible();
      const progress = page.locator('dl').filter({ hasText: '产物就绪状态' });
      await expect(progress.getByText('请在 App 赛事管理查看待核数', { exact: true })).toBeVisible();
      await expect(progress.getByText(label, { exact: true })).toBeVisible();
      await expect(progress.getByText('离线包就绪状态', { exact: true })).toHaveCount(0);
      await expect(page.getByTestId('telemetry-bento')).toHaveCount(1);
      await expect(page.getByTestId('telemetry-bento')).toBeVisible();

      if (hasUnknownTimes) {
        const telemetry = page.getByTestId('telemetry-bento');
        const punch = telemetry.getByRole('list', { name: '已上传打卡' })
          .getByRole('listitem').filter({ hasText: '打卡 · 点位 3' });
        await expect(punch.getByText('打卡时间未确认')).toBeVisible();
        await expect(punch.getByText('用时 2:00')).toBeVisible();
        const appeal = telemetry.getByRole('listitem').filter({ hasText: '申诉 · 待裁决' });
        await expect(appeal.getByText('提交时间未记录')).toBeVisible();
        await expect(telemetry.getByText('打卡数暂不可确认')).toBeVisible();
        await expect(telemetry.getByText('— / 2', { exact: true })).toBeVisible();
        if (screenshotPath) await page.screenshot({ path: screenshotPath });
      }

      if (mapMode === 'ONLINE' && status === 'DRAFT') {
        const telemetry = page.getByTestId('telemetry-bento');
        await expect(telemetry.getByText('暂无遥测记录')).toBeVisible();
        await page.clock.install();
        await page.evaluate(() => {
          Object.defineProperty(document, 'hidden', { configurable: true, value: true });
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await page.clock.fastForward(8000);
        expect(feedRequests).toBe(1);
        telemetryUnavailable = true;
        await page.evaluate(() => {
          Object.defineProperty(document, 'hidden', { configurable: true, value: false });
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await expect(telemetry.getByText('遥测更新失败，正显示上次数据。')).toBeVisible();
        await expect(telemetry.getByText('暂无遥测记录')).toBeVisible();
        telemetryUnavailable = false;
        await page.clock.fastForward(7500);
        await expect(telemetry.getByRole('status')).toHaveCount(0);
        expect(feedRequests).toBe(3);
      }

      const online = page.getByRole('button', { name: '编辑路线', exact: true });
      const image = page.getByRole('button', { name: '进入布点与坐标关联', exact: true });
      const isDraft = status === 'DRAFT';
      await expect(online, `${mapMode} ${status} online entry`).toHaveCount(
        Number(isDraft && mapMode === 'ONLINE'),
      );
      await expect(image, `${mapMode} ${status} image entry`).toHaveCount(
        Number(isDraft && mapMode === 'IMAGE'),
      );
      if (isDraft) {
        await (mapMode === 'ONLINE' ? online : image).click();
        await expect(page).toHaveURL(new URL(`${routePath}/course`, baseUrl).href);
      }
      console.log(`${mapMode} ${status} PASS`);
    } finally {
      await page.unrouteAll({ behavior: 'wait' });
    }
  }
} finally {
  await browser.close();
}
