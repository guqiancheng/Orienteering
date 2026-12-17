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
    let appeals = hasUnknownTimes ? [
      { run_id: 1, bib: '02', player_name: '选手乙' },
      { run_id: 2, bib: '03', player_name: '选手丙' },
    ] : [];
    const finishes = Array.from({ length: 8 }, (_, index) => ({
      id: `2.${index}`, kind: 'finish', occurred_at: 1700000000000 - index,
      bib: String(index + 10), player_name: '完赛选手',
      elapsed_ms: 180000,
    }));
    let feedRequests = 0;
    let summaryRequests = 0;
    let telemetryUnavailable = false;
    const mockApi = async (route) => {
      const { pathname: path, searchParams } = new URL(route.request().url());
      if (path === `/api/v1/admin/events/${eventId}`) {
        await route.fulfill({
          json: { ...event, map_mode: mapMode, status, artifact_revision: revision },
        });
      } else if (path.endsWith('/telemetry/feed')) {
        feedRequests++;
        expect(searchParams.has('kind')).toBe(false);
        if (telemetryUnavailable) {
          await route.fulfill({ status: 503, json: { code: 'UNAVAILABLE', message: 'Retry' } });
        } else {
          await route.fulfill({ json: { entries: hasUnknownTimes ? finishes : [], next_cursor: null } });
        }
      } else if (path.endsWith('/telemetry/summary')) {
        summaryRequests++;
        await route.fulfill({ json: {
          active_runners: 0, total_runners: 0, finished_runners: 0, finish_rate: 0,
          fastest_pace_sec_per_km: null, leader_bib: null,
          recent_10m_finishes: hasUnknownTimes ? 2 : 0, pending_appeals_count: appeals.length,
          pending_appeals: appeals, pending_clock_reviews_count: 1,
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
        const pending = telemetry.getByRole('list', { name: '待裁决申诉', exact: true });
        await expect(pending.getByRole('listitem')).toHaveCount(2);
        await expect(telemetry.getByRole('list', { name: '近期完赛冲线' }).getByRole('listitem')).toHaveCount(8);
        await expect(telemetry.getByText('待核时 1 人')).toBeVisible();
        expect(feedRequests).toBe(1);
        expect(summaryRequests).toBe(1);
        if (screenshotPath) await page.screenshot({ path: screenshotPath, fullPage: true });
        await page.clock.install();
        appeals = appeals.slice(1);
        await page.clock.fastForward(7500);
        await expect(pending.getByRole('listitem')).toHaveCount(1);
        await expect(pending.getByText('#03 选手丙')).toBeVisible();
        await expect(pending.getByText('#02 选手乙')).toHaveCount(0);
        expect(feedRequests).toBe(2);
        expect(summaryRequests).toBe(2);
      }

      if (mapMode === 'ONLINE' && status === 'DRAFT') {
        const telemetry = page.getByTestId('telemetry-bento');
        await expect(telemetry.getByText('暂无完赛记录')).toBeVisible();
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
        await expect(telemetry.getByText('暂无完赛记录')).toBeVisible();
        telemetryUnavailable = false;
        await page.clock.fastForward(7500);
        await expect(telemetry.getByRole('status')).toHaveCount(0);
        expect(feedRequests).toBe(3);
        expect(summaryRequests).toBe(3);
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
