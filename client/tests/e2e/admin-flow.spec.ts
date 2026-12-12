/**
 * M5-1 web-admin end-to-end: login → create event → AMap point picking →
 * save course → render / publish / artifact download.
 *
 * The UI covers login, creation and real AMap map-click course editing against
 * the live backend. Render / publish / download are exercised through the same
 * vite proxy via the API request context: the detail-page artifact buttons are
 * still wired to artifactMock (registered pending decision, outside this
 * task's authorized paths), so the bytes are verified against the real backend
 * instead of the mock. See the delivery report for the wiring gap.
 */
import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';

const ADMIN_PASSWORD = 'e2e-admin-password';
const API = '/api/v1';
const ARTIFACT_NAMES = ['map_player.png', 'map_player.pdf', 'map_staff.png', 'map_staff.pdf', 'cards.pdf'];
// The flow needs the real AMap basemap: the browser side loads the JS API and
// the backend renders the artifacts through the web-service key.
const REQUIRED_AMAP_ENV = ['AMAP_WEB_SERVICE_KEY', 'VITE_AMAP_JS_KEY', 'VITE_AMAP_SECURITY_CODE'];

test('admin login, map course editing, render and artifact download', async ({ page, request }) => {
  const missing = REQUIRED_AMAP_ENV.filter((name) => !process.env[name]?.trim());
  test.skip(missing.length > 0, `缺少高德 Key，无法运行真实底图流程：${missing.join('、')}`);

  // --- login: wrong password rejected, correct password enters the console ---
  await page.goto('/login');
  await page.locator('#admin-password').fill('wrong-password');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('#admin-password-error')).not.toBeEmpty();
  await expect(page).toHaveURL(/\/login$/);

  await page.locator('#admin-password').fill(ADMIN_PASSWORD);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page).toHaveURL(/\/events$/);

  // --- create a draft event ---------------------------------------------------
  await page.getByRole('button', { name: '新建赛事' }).click();
  await expect(page).toHaveURL(/\/events\/new$/);
  await page.locator('#event-name').fill('M5 网页端到端赛');
  await page.locator('#event-admin-pin').fill('2468');
  await page.getByRole('button', { name: '创建草稿' }).click();
  await expect(page).toHaveURL(/\/events\/\d+$/);
  const eventId = Number(page.url().match(/\/events\/(\d+)$/)?.[1]);
  expect(eventId).toBeGreaterThan(0);

  // --- course editor: real AMap map clicks place the route -------------------
  await page.getByRole('button', { name: '编辑路线' }).click();
  await expect(page).toHaveURL(new RegExp(`/events/${eventId}/course$`));
  await expect(page.getByRole('button', { name: '放大地图' })).toBeVisible({ timeout: 60_000 });

  const region = page.getByRole('region', { name: '高德地图选点区域' });
  const box = await region.boundingBox();
  expect(box).not.toBeNull();
  const clickMap = async (fx: number, fy: number) => {
    await region.click({ position: { x: box!.width * fx, y: box!.height * fy } });
    // AMap swallows map clicks while a zoom/fit animation is running.
    await page.waitForTimeout(400);
  };

  // Append mode is the default: three clicks add three controls with codes.
  // The first point triggers an auto-fit that zooms onto the lone marker, so
  // zoom back out before placing the rest to keep clicks off the overlays.
  await clickMap(0.3, 0.3);
  await expect(page.getByText('1 个打卡点', { exact: true })).toBeVisible();
  await page.waitForTimeout(800);
  for (let i = 0; i < 4; i += 1) {
    await page.getByRole('button', { name: '缩小地图' }).click();
    await page.waitForTimeout(350);
  }
  await page.waitForTimeout(1200);
  await clickMap(0.7, 0.35);
  await expect(page.getByText('2 个打卡点', { exact: true })).toBeVisible();
  await clickMap(0.25, 0.25);
  await expect(page.getByText('3 个打卡点', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: '设置起点' }).click();
  await clickMap(0.8, 0.75);
  await page.getByRole('button', { name: '设置终点' }).click();
  await clickMap(0.45, 0.8);

  await expect(page.getByText('可保存', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '保存路线' }).click();
  await expect(page.getByRole('status').filter({ hasText: '已保存路线' })).toBeVisible();

  // --- render / publish / download over the same proxy, real backend ----------
  const api = request;
  const login = await api.post(`${API}/admin/login`, { data: { password: ADMIN_PASSWORD } });
  expect(login.status()).toBe(200);
  const auth = { Authorization: `Bearer ${(await login.json()).token}` };

  const detail = await api.get(`${API}/admin/events/${eventId}`, { headers: auth });
  expect(detail.status()).toBe(200);
  const checkpoints = (await detail.json()).checkpoints as Array<{ kind: string }>;
  expect(checkpoints.filter((point) => point.kind === 'CONTROL')).toHaveLength(3);

  const render = await api.post(`${API}/admin/events/${eventId}/render`, { headers: auth });
  expect(render.status()).toBe(200);
  const renderBody = await render.json();
  expect(Object.keys(renderBody.artifacts).sort()).toEqual([...ARTIFACT_NAMES].sort());
  for (const [name, descriptor] of Object.entries<any>(renderBody.artifacts)) {
    expect(descriptor.status).toBe('READY');
    const download = await api.get(descriptor.download_url, { headers: auth });
    expect(download.status(), name).toBe(200);
    const bytes = await download.body();
    const magic = name.endsWith('.pdf') ? '%PDF-' : '\x89PNG\r\n\x1a\n';
    expect(bytes.subarray(0, magic.length).toString('latin1'), name).toBe(magic);
    expect(createHash('sha256').update(bytes).digest('hex'), name).toBe(descriptor.sha256);
  }

  const publish = await api.post(`${API}/admin/events/${eventId}/publish`, { headers: auth });
  expect(publish.status()).toBe(200);
  const publishBody = await publish.json();
  expect(publishBody.join_code).toMatch(/^[A-Z0-9]{6}$/);
  const qr = await api.get(publishBody.join_qr_url, { headers: auth });
  expect(qr.status()).toBe(200);
  expect((await qr.body()).subarray(0, 8).toString('latin1')).toBe('\x89PNG\r\n\x1a\n');
});
