/**
 * Web-admin end-to-end: login → create event → AMap point picking → save course
 * → real render / artifact downloads / publish / reload / unpublish.
 *
 * Every artifact action is driven through the actual detail-page buttons and
 * the same authenticated vite proxy used by the browser. Two intercepted
 * failures verify that request errors never produce a success state.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

const ADMIN_PASSWORD = 'e2e-admin-password';
const API = '/api/v1';
const ARTIFACT_NAMES = ['map_player.png', 'map_player.pdf', 'map_staff.png', 'map_staff.pdf', 'cards.pdf'];
// The flow needs the real AMap basemap: the browser side loads the JS API and
// the backend renders the artifacts through the web-service key.
const REQUIRED_AMAP_ENV = ['AMAP_WEB_SERVICE_KEY', 'VITE_AMAP_JS_KEY', 'VITE_AMAP_SECURITY_CODE'];

test('admin renders, downloads, publishes, reloads and unpublishes real artifacts', async ({
  page,
  request,
}) => {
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

  // --- API observer: independently verify persisted state and downloaded bytes.
  const login = await request.post(`${API}/admin/login`, {
    data: { password: ADMIN_PASSWORD },
  });
  expect(login.status()).toBe(200);
  const auth = { Authorization: `Bearer ${(await login.json()).token}` };
  const getDetail = async () => {
    const response = await request.get(`${API}/admin/events/${eventId}`, { headers: auth });
    expect(response.status()).toBe(200);
    return response.json();
  };

  await page.getByRole('button', { name: '返回赛事详情' }).click();
  await expect(page).toHaveURL(new RegExp(`/events/${eventId}$`));
  const panel = page.getByRole('region', { name: '产物与发布' });
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('artifact-mock-warning')).toHaveCount(0);

  // A failed render stays on the draft page, shows the real server error, and
  // must not claim that an artifact revision was generated.
  let failNextRender = true;
  await page.route(`**${API}/admin/events/${eventId}/render`, async (route) => {
    if (!failNextRender) return route.continue();
    failNextRender = false;
    await route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({
        code: 'BASEMAP_UNAVAILABLE',
        message: '测试注入：底图服务不可用',
        details: {},
      }),
    });
  });
  await panel.getByRole('button', { name: '生成整套产物' }).click();
  await expect(panel.getByTestId('artifact-action-error')).toContainText(
    '测试注入：底图服务不可用',
  );
  await expect(panel.getByTestId('artifact-action-notice')).toHaveCount(0);
  expect((await getDetail()).artifact_revision).toBeNull();

  // The retry performs the real render and refreshes persisted descriptors.
  await panel.getByRole('button', { name: '生成整套产物' }).click();
  await expect(panel.getByTestId('artifact-action-notice')).toContainText(
    '已按路线版本 2 生成整套产物',
  );
  const rendered = await getDetail();
  expect(rendered.artifact_revision).toBe(rendered.course_revision);
  for (const name of ARTIFACT_NAMES) {
    expect(rendered.artifacts[name].status).toBe('READY');
  }

  // A failed download shows the server error and cannot be reported as saved.
  let failNextDownload = true;
  await page.route(`**${API}/admin/events/${eventId}/artifacts/map_player.pdf`, async (route) => {
    if (!failNextDownload) return route.continue();
    failNextDownload = false;
    await route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({
        code: 'ARTIFACT_NOT_FOUND',
        message: '测试注入：产物文件缺失',
        details: {},
      }),
    });
  });
  const failedDownloadRow = panel.getByRole('listitem').filter({ hasText: 'map_player.pdf' });
  await failedDownloadRow.getByRole('button', { name: '下载' }).click();
  await expect(panel.getByTestId('artifact-action-error')).toContainText(
    '测试注入：产物文件缺失',
  );
  await expect(panel.getByTestId('artifact-action-notice')).toHaveCount(0);

  // Click every real download and validate the saved file against the SHA-256
  // recorded by the backend, not merely against a successful HTTP status.
  for (const name of ARTIFACT_NAMES) {
    const row = panel.getByRole('listitem').filter({ hasText: name });
    const downloadPromise = page.waitForEvent('download');
    await row.getByRole('button', { name: '下载' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(name);
    const path = await download.path();
    expect(path).not.toBeNull();
    const bytes = await readFile(path!);
    const magic = name.endsWith('.pdf') ? '%PDF-' : '\x89PNG\r\n\x1a\n';
    expect(bytes.subarray(0, magic.length).toString('latin1'), name).toBe(magic);
    expect(createHash('sha256').update(bytes).digest('hex'), name).toBe(
      rendered.artifacts[name].sha256,
    );
  }

  // A failed publish must not show a code, QR or success notice.
  let failNextPublish = true;
  await page.route(`**${API}/admin/events/${eventId}/publish`, async (route) => {
    if (!failNextPublish) return route.continue();
    failNextPublish = false;
    await route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({
        code: 'ARTIFACTS_OUTDATED',
        message: '测试注入：产物版本不一致',
        details: {},
      }),
    });
  });
  await panel.getByRole('button', { name: '发布赛事' }).click();
  const publishDialog = page.getByRole('dialog', { name: '确认发布赛事？' });
  await publishDialog.getByRole('button', { name: '确认发布' }).click();
  await expect(panel.getByTestId('artifact-action-error')).toContainText(
    '测试注入：产物版本不一致',
  );
  await expect(panel.getByTestId('published-entry')).toHaveCount(0);
  expect((await getDetail()).status).toBe('DRAFT');

  // Real publish: code and QR come from the backend, and the public player
  // lookup can find exactly this event by that code.
  await panel.getByRole('button', { name: '发布赛事' }).click();
  await publishDialog.getByRole('button', { name: '确认发布' }).click();
  await expect(panel.getByTestId('artifact-action-notice')).toContainText('赛事已发布，赛事码');
  await expect(panel.getByTestId('published-entry')).toBeVisible();
  await expect(panel.getByTestId('join-qr-image')).toBeVisible();
  await expect
    .poll(() => panel.getByTestId('join-qr-image').evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBeGreaterThan(0);
  const published = await getDetail();
  expect(published.status).toBe('PUBLISHED');
  const joinCode = published.join_code as string;
  expect(joinCode).toMatch(/^[A-Z0-9]{6}$/);
  await expect(panel.getByTestId('join-code')).toHaveText(joinCode);
  const publicLookup = await request.get(`${API}/events/by-code/${joinCode}`);
  expect(publicLookup.status()).toBe(200);
  expect((await publicLookup.json()).event_id).toBe(eventId);

  // A full browser reload must recover the same persisted publish state and QR.
  await page.reload();
  const reloadedPanel = page.getByRole('region', { name: '产物与发布' });
  await expect(reloadedPanel.getByTestId('join-code')).toHaveText(joinCode);
  await expect(reloadedPanel.getByRole('button', { name: '撤回发布' })).toBeVisible();
  await expect(reloadedPanel.getByTestId('join-qr-image')).toBeVisible();
  await expect
    .poll(() =>
      reloadedPanel.getByTestId('join-qr-image').evaluate((img: HTMLImageElement) => img.naturalWidth),
    )
    .toBeGreaterThan(0);
  const qrResponse = await request.get(
    `${API}/admin/events/${eventId}/artifacts/join_qr.png`,
    { headers: auth },
  );
  expect(qrResponse.status()).toBe(200);
  expect((await qrResponse.body()).subarray(0, 8).toString('latin1')).toBe(
    '\x89PNG\r\n\x1a\n',
  );

  // A failed unpublish keeps the published entry visible and shows the error.
  let failNextUnpublish = true;
  await page.route(`**${API}/admin/events/${eventId}/unpublish`, async (route) => {
    if (!failNextUnpublish) return route.continue();
    failNextUnpublish = false;
    await route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({
        code: 'EVENT_HAS_RUNNERS',
        message: '测试注入：已有选手报名，不能撤回',
        details: {},
      }),
    });
  });
  await reloadedPanel.getByRole('button', { name: '撤回发布' }).click();
  const failedUnpublishDialog = page.getByRole('dialog', { name: '确认撤回发布？' });
  await failedUnpublishDialog.getByRole('button', { name: '确认撤回' }).click();
  await expect(reloadedPanel.getByTestId('artifact-action-error')).toContainText(
    '测试注入：已有选手报名，不能撤回',
  );
  await expect(reloadedPanel.getByTestId('published-entry')).toBeVisible();
  expect((await getDetail()).status).toBe('PUBLISHED');

  // With zero registrations the real unpublish succeeds, returns to DRAFT and
  // removes the active entry UI. Reload verifies that this too is persisted.
  await reloadedPanel.getByRole('button', { name: '撤回发布' }).click();
  const unpublishDialog = page.getByRole('dialog', { name: '确认撤回发布？' });
  await unpublishDialog.getByRole('button', { name: '确认撤回' }).click();
  await expect(reloadedPanel.getByTestId('artifact-action-notice')).toContainText('已撤回发布');
  await expect(reloadedPanel.getByRole('button', { name: '发布赛事' })).toBeVisible();
  await expect(reloadedPanel.getByTestId('published-entry')).toHaveCount(0);
  await expect(reloadedPanel.getByTestId('unpublished-code')).toContainText(joinCode);
  const unpublished = await getDetail();
  expect(unpublished.status).toBe('DRAFT');
  expect(unpublished.join_code).toBe(joinCode);

  await page.reload();
  const afterReload = page.getByRole('region', { name: '产物与发布' });
  await expect(afterReload.getByRole('button', { name: '发布赛事' })).toBeVisible();
  await expect(afterReload.getByTestId('published-entry')).toHaveCount(0);
  await expect(afterReload.getByTestId('unpublished-code')).toContainText(joinCode);
});
