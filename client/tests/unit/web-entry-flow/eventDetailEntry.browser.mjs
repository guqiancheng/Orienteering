import { chromium, expect } from '@playwright/test';

// Start an isolated Web preview before running this script.
const baseUrl = process.env.EVENT_DETAIL_URL ?? 'http://127.0.0.1:15515';
const eventId = 1;
const eventName = '入口回归赛事';
const routePath = `/events/${eventId}`;
const event = {
  id: eventId,
  name: eventName,
  gps_radius_m: 30,
  total_distance_m: null,
  course_revision: 1,
  artifact_revision: null,
  artifacts: {},
  state_version: 1,
  max_runners: 100,
  registered_count: 0,
  registration_cancelled_count: 0,
  occupied_count: 0,
  created_at: 1700000000,
  checkpoints: [],
};

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    localStorage.setItem('orienteering.admin.token.v1', 'detail-regression-token');
  });

  for (const mapMode of ['ONLINE', 'IMAGE']) {
    for (const status of ['DRAFT', 'PUBLISHED', 'ENDED']) {
      const mockApi = async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === `/api/v1/admin/events/${eventId}`) {
          await route.fulfill({ json: { ...event, map_mode: mapMode, status } });
        } else {
          await route.abort();
        }
      };
      await page.route('**/api/v1/**', mockApi);
      try {
        await page.goto(new URL(routePath, baseUrl).href);
        await expect(page.getByRole('heading', { name: eventName, exact: true }).first()).toBeVisible();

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
  }
} finally {
  await browser.close();
}
