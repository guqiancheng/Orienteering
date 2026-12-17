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
    const mockApi = async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === `/api/v1/admin/events/${eventId}`) {
        await route.fulfill({
          json: { ...event, map_mode: mapMode, status, artifact_revision: revision },
        });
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
      await expect(page.getByTestId('telemetry-bento')).toBeHidden();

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
        if (screenshotPath && mapMode === 'ONLINE') {
          await page.screenshot({ path: screenshotPath });
        }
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
