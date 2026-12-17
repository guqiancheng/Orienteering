import { stat } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { createServer } from 'vite';

const { RACE_BACKEND: backend, RACE_EVENT: event, RACE_CODE: code, RACE_PIN: pin,
  RACE_QR_VIDEO: video, RACE_WEB_PASSWORD: password, RACE_BROWSER_CHANNEL: channel,
  RACE_BROWSER_TEMP: tempDir, RACE_MIXED: mixed, RACE_NORMAL: normal, RACE_ABANDON: abandon } = process.env;
const eventApi = '/api/v1/events/' + event;
const check = expect.configure({ timeout: 15_000 });
const servers = [];
let browser;
let extraBrowser;

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close((err) => (err ? reject(err) : resolve(address.port)));
    });
  });
}

async function startFrontend(target) {
  process.env.VITE_TARGET = target;
  process.env.VITE_API_PROXY_TARGET = backend;
  const port = await freePort();
  const server = await createServer({
    cacheDir: join(tempDir, '.vite-' + target),
    server: { host: '127.0.0.1', port, strictPort: true, hmr: false },
  });
  expect((server.config.env.VITE_AMAP_JS_KEY ?? '').trim()).toBe('');
  expect((server.config.env.VITE_AMAP_SECURITY_CODE ?? '').trim()).toBe('');
  servers.push(server);
  await server.listen();
  return 'http://127.0.0.1:' + server.httpServer.address().port;
}

async function request(path, body, token) {
  const response = await fetch(backend + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  expect(response.ok, path + ' ' + JSON.stringify(response.ok ? {} : result)).toBe(true);
  return result;
}

async function administerMixedRace(mobile, { appeal, dnf, clock_review: clockReview, approved_duration_ms: approvedDurationMs }) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const marshal = await context.newPage();
  await marshal.goto(mobile + '/admin/login');
  await marshal.locator('#admin-event-ref').fill(code);
  await marshal.locator('#admin-pin').fill(pin);
  await marshal.getByRole('button', { name: '登录赛事管理' }).click();
  await check(marshal).toHaveURL(/\/monitor$/);

  const nav = marshal.getByRole('navigation', { name: '管理员页面切换' });
  const openEnd = () => nav.getByRole('button', { name: '关赛', exact: true }).click();
  await openEnd();
  await check(marshal.getByRole('heading', { name: '关赛预览' })).toBeVisible();
  await check(marshal.getByRole('heading', { name: /^待处理申诉 · 强制关赛维持原判（1）$/ })).toBeVisible();
  await check(marshal.getByRole('heading', { name: /^待核时 · 强制关赛需统一驳回（1）$/ })).toBeVisible();
  await check(marshal.getByRole('heading', { name: /^仍在查看与申诉期内（1）$/ })).toBeVisible();
  await check(marshal.getByRole('button', { name: '正常关赛', exact: true })).toBeDisabled();

  await nav.getByRole('button', { name: '申诉', exact: true }).click();
  await check(marshal.getByText(`${appeal.player_name} · 参赛号 ${appeal.bib}`, { exact: true })).toBeVisible();
  await marshal.getByRole('button', { name: '处理申诉', exact: true }).click();
  await check(marshal.getByRole('heading', { name: `${appeal.player_name} · 参赛号 ${appeal.bib}` })).toBeVisible();
  await check(marshal.getByText('请复核点标', { exact: true })).toBeVisible();
  await marshal.getByRole('button', { name: '驳回申诉', exact: true }).click();
  const review = marshal.getByRole('dialog', { name: /^驳回申诉/ });
  await review.getByLabel('仲裁说明').fill('点标与该检查点不符');
  await review.getByRole('button', { name: '确认驳回', exact: true }).click();
  await check(marshal.getByText('申诉已驳回，成绩维持无效。', { exact: true })).toBeVisible();
  await nav.getByRole('button', { name: '申诉', exact: true }).click();
  await check(marshal.getByRole('heading', { name: '暂无待处理申诉' })).toBeVisible();

  await nav.getByRole('button', { name: '待核时', exact: true }).click();
  await check(marshal.getByText(`${clockReview.player_name} · ${clockReview.bib}`, { exact: true })).toBeVisible();
  await marshal.getByRole('button', { name: '批准核时', exact: true }).click();
  const clockDialog = marshal.getByRole('dialog');
  await clockDialog.locator('#clock-approve-duration').fill(String(approvedDurationMs / 1000));
  await clockDialog.getByRole('button', { name: '确认核准', exact: true }).click();
  await check(marshal.getByText('已处理', { exact: true })).toBeVisible();

  await openEnd();
  const dnfHeading = marshal.getByRole('heading', { name: /^未收到停表回执 · 强制关赛记为未完赛（1）$/ });
  await check(dnfHeading).toBeVisible();
  const dnfList = dnfHeading.locator('..').getByRole('listitem');
  await check(dnfList).toHaveCount(1);
  await check(dnfList.getByText(`${dnf.player_name} · 参赛号 ${dnf.bib}`, { exact: true })).toBeVisible();
  const reviewHeading = marshal.getByRole('heading', { name: /^仍在查看与申诉期内（1）$/ });
  await check(reviewHeading).toBeVisible();
  await check(reviewHeading.locator('..').getByRole('listitem').getByText(`${clockReview.player_name} · 参赛号 ${clockReview.bib}`, { exact: true })).toBeVisible();
  await check(marshal.getByRole('heading', { name: /^待处理申诉 · 强制关赛维持原判/ })).toHaveCount(0);
  await check(marshal.getByRole('heading', { name: /^待核时 · 强制关赛需统一驳回/ })).toHaveCount(0);
  await check(marshal.getByRole('button', { name: '正常关赛', exact: true })).toBeDisabled();
  await marshal.getByRole('button', { name: '强制关赛', exact: true }).click();

  const dialog = marshal.getByRole('dialog', { name: '强制关赛确认' });
  const confirmEnd = dialog.getByRole('button', { name: '确认强制关赛', exact: true });
  const confirmDnf = dialog.getByRole('checkbox', { name: '未收到停表回执的 1 名选手记为未完赛。' });
  const confirmReview = dialog.getByRole('checkbox', { name: '提前锁定 1 条记录，选手不能再确认成绩或申诉。' });
  const isEndRequest = (request) => request.method() === 'POST' && new URL(request.url()).pathname === eventApi + '/end';
  const endRequests = [];
  marshal.on('request', (request) => { if (isEndRequest(request)) endRequests.push(request); });
  await check(confirmDnf).not.toBeChecked();
  await check(confirmReview).not.toBeChecked();
  await confirmEnd.click();
  await check(dialog.getByText('请核对受影响的选手，逐项勾选确认后再强制关赛。', { exact: true })).toBeVisible();
  expect(endRequests).toHaveLength(0);

  await confirmDnf.check();
  await confirmEnd.click();
  await check(dialog.getByText('请核对受影响的选手，逐项勾选确认后再强制关赛。', { exact: true })).toBeVisible();
  expect(endRequests).toHaveLength(0);

  await confirmReview.check();
  const submitted = marshal.waitForResponse((response) => isEndRequest(response.request()));
  await confirmEnd.click();
  const end = await submitted;
  expect(end.status()).toBe(200);
  expect(end.request().postDataJSON()).toMatchObject({
    mode: 'FORCE',
    confirm_dnf_run_ids: [dnf.run_id],
    confirm_in_review_window_run_ids: [clockReview.run_id],
  });
  // 1 名未确认有效选手 + 1 名弃权 + 1 名 DNF 共 3 条记录在关赛时由 NONE 自动锁定为 AUTO_LOCKED。
  expect(await end.json()).toMatchObject({ status: 'ENDED', dnf_count: 1, auto_locked_count: 3 });
  await check(marshal.getByText('赛事已结束，排行榜已锁定。', { exact: true })).toBeVisible();
  await marshal.getByRole('button', { name: '查看锁定排行榜', exact: true }).click();
  await check(marshal.getByText('已锁定', { exact: true })).toBeVisible();
  const entries = marshal.getByRole('listitem').filter({ hasText: /· 参赛号/ });
  await check(entries).toHaveCount(8);
  await check(entries.filter({ hasText: appeal.player_name })).toHaveCount(0);
  await check(entries.filter({ hasText: dnf.player_name })).toHaveCount(0);
  await context.close();
  console.log('[混合赛管理员] 界面驳回申诉、批准核时并勾选未完赛与申诉期名单后强制关赛，榜单锁定 8 人');
}

async function verifyBrowserRace(mobile, web) {
  const playerContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await playerContext.grantPermissions(['camera'], { origin: mobile });
  const player = await playerContext.newPage();
  await player.goto(mobile + '/join');
  const playerScanStart = Date.now();
  await player.getByRole('button', { name: '扫描二维码' }).click();
  await check(player.locator('#join-code')).toHaveValue(code);
  console.log(`[扫码耗时] 浏览器场景·选手报名: ${Date.now() - playerScanStart}ms`);
  await player.locator('#player-name').fill('扫码测试选手');
  await player.getByRole('button', { name: '报名并进入候赛' }).click();
  await check(player.getByText('候赛中', { exact: true })).toBeVisible();
  await playerContext.close();
  console.log('[移动端] 正式赛事码解码通过，选手报名进入候赛');

  const marshalContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await marshalContext.grantPermissions(['camera'], { origin: mobile });
  const marshal = await marshalContext.newPage();
  await marshal.goto(mobile + '/admin/login');
  const marshalScanStart = Date.now();
  await marshal.getByRole('button', { name: '扫描参赛码或草稿采点码', exact: true }).click();
  await check(marshal.locator('#admin-event-ref')).toHaveValue(code);
  console.log(`[扫码耗时] 浏览器场景·管理员登录: ${Date.now() - marshalScanStart}ms`);
  await marshal.locator('#admin-pin').fill(pin);
  await marshal.getByRole('button', { name: '登录赛事管理' }).click();
  await check(marshal).toHaveURL(/\/monitor$/);
  await check(marshal.getByText('实时态势', { exact: true })).toBeVisible();
  console.log('[移动端] 同一赛事码解码通过，管理员以 PIN 进入监控');

  const page = await browser.newPage();
  await page.goto(web + '/login');
  await page.locator('#admin-password').fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await check(page).toHaveURL(/\/events$/);
  await page.getByRole('button', { name: '新建赛事' }).click();
  await page.locator('#event-name').fill('网页建赛测试');
  await page.getByLabel('App 管理员 PIN').fill(pin);
  await page.locator('input[name="map-mode"][value="IMAGE"]').check();
  await page.getByRole('button', { name: '创建草稿' }).click();
  await check(page).toHaveURL(/\/events\/\d+$/);
  await check(page.getByRole('heading', { name: '网页建赛测试' })).toBeVisible();

  await page.goto(web + '/events/' + event);
  await check(page.getByText('最快配速', { exact: true })).toBeVisible();
  const telemetry = page.getByRole('region', { name: '实时遥测' });
  const metric = (label) => telemetry.locator('.tac-metric')
    .filter({ has: page.getByText(label, { exact: true }) }).locator('.tac-metric__value');
  await check(metric('冲线人数')).toHaveText('2');
  await check(metric('核验完成人数')).toHaveText('2');
  await check(metric('成绩有效人数')).toHaveText('1');
  const runner = await request(eventApi + '/runs', {
    player_name: '网页观测选手',
    device_id: 'browser-flow-test',
    join_request_id: 'browser-flow-test',
  });
  const runApi = '/api/v1/runs/' + runner.run_id;
  const start = { started_at_device: Date.now(), started_boot_id: 'browser-boot', started_elapsed_ms: 1000 };
  await request(runApi + '/start', start, runner.run_token);
  await check(metric('已起跑（在途）/ 总人数')).toHaveText('1 / 4');
  await request(runApi + '/finish-intent', {
    type: 'FINISHED',
    ...start,
    finished_at_device: start.started_at_device + 65000,
    finished_boot_id: start.started_boot_id,
    finished_elapsed_ms: 66000,
    expected_attempt_ids: ['pending-one', 'pending-two', 'pending-three'],
  }, runner.run_token);
  await check(telemetry.getByRole('list', { name: '近期完赛冲线' }).getByText(/网页观测选手/)).toBeVisible();
  await check(metric('冲线人数')).toHaveText('3');
  await check(metric('核验完成人数')).toHaveText('2');
  await check(metric('成绩有效人数')).toHaveText('1');
  await marshal.getByRole('button', { name: '立即刷新现场看板' }).click();
  const marshalMetric = (label) => marshal.locator('div.rounded-lg')
    .filter({ has: marshal.getByText(label, { exact: true }) });
  const marshalMetricValue = (label) => marshalMetric(label).locator('p').nth(1);
  const marshalMetricHint = (label) => marshalMetric(label).locator('p').nth(2);
  await check(marshalMetricValue('在途 / 总人数')).toHaveText('0 / 4');
  await check(marshalMetricHint('在途 / 总人数')).toHaveText('冲线率 75.0% · 冲线 3');
  await check(marshalMetricValue('核验完成')).toHaveText('2');
  await check(marshalMetricValue('成绩有效')).toHaveText('1');
  console.log('[网页/移动对账] 冲线/核验完成/成绩有效=3/2/1，双端指标一致');
  console.log('[网页端] 登录和创建草稿通过，赛事页自动更新在途人数和冲线动态');

  const session = await request(eventApi + '/admin-session', { pin });
  const preview = await request(eventApi + '/end-preview', undefined, session.admin_token);
  await marshal.getByRole('navigation', { name: '管理员页面切换' }).getByRole('button', { name: '关赛', exact: true }).click();
  await check(marshal.getByRole('heading', { name: '关赛预览' })).toBeVisible();
  const dnfHeading = marshal.getByRole('heading', { name: /^未收到停表回执 · 强制关赛记为未完赛（1）$/ });
  await check(dnfHeading).toBeVisible();
  await check(dnfHeading.locator('..').getByRole('listitem').getByText(/扫码测试选手/)).toBeVisible();
  const incompleteHeading = marshal.getByRole('heading', { name: /^已停表但照片未传齐（1）$/ });
  await check(incompleteHeading).toBeVisible();
  await check(incompleteHeading.locator('..').getByRole('listitem').getByText(/网页观测选手/)).toBeVisible();

  await marshal.getByRole('button', { name: '强制关赛', exact: true }).click();
  const dialog = marshal.getByRole('dialog', { name: '强制关赛确认' });
  const confirmEnd = dialog.getByRole('button', { name: '确认强制关赛', exact: true });
  const confirmDnf = dialog.getByRole('checkbox', { name: '未收到停表回执的 1 名选手记为未完赛。' });
  const confirmIncomplete = dialog.getByRole('checkbox', {
    name: '已停表的 1 名选手记为照片未传齐， 保留停表回执和原因，不计入排名。',
  });
  const isEndRequest = (req) => req.method() === 'POST' && new URL(req.url()).pathname === eventApi + '/end';
  const endRequests = [];
  marshal.on('request', (req) => { if (isEndRequest(req)) endRequests.push(req); });
  await confirmEnd.click();
  await check(dialog.getByText('请核对受影响的选手，逐项勾选确认后再强制关赛。', { exact: true })).toBeVisible();
  expect(endRequests).toHaveLength(0);

  await confirmDnf.check();
  await confirmEnd.click();
  await check(dialog.getByText('请核对受影响的选手，逐项勾选确认后再强制关赛。', { exact: true })).toBeVisible();
  expect(endRequests).toHaveLength(0);

  await confirmIncomplete.check();
  const lateRunner = await request(eventApi + '/runs', {
    player_name: '陈旧预览新增选手',
    device_id: 'stale-preview-runner',
    join_request_id: 'stale-preview-runner',
  });
  const staleSubmitted = marshal.waitForResponse((res) => isEndRequest(res.request()));
  await confirmEnd.click();
  const staleEnd = await staleSubmitted;
  expect(staleEnd.status()).toBe(409);
  await check(marshal.getByText('关赛未完成。请核对刷新后的名单，再重新确认。', { exact: true })).toBeVisible();
  const refreshedDnfHeading = marshal.getByRole('heading', { name: /^未收到停表回执 · 强制关赛记为未完赛（2）$/ });
  await check(refreshedDnfHeading).toBeVisible();
  await check(refreshedDnfHeading.locator('..').getByRole('listitem').getByText(/陈旧预览新增选手/)).toBeVisible();

  await marshal.getByRole('button', { name: '强制关赛', exact: true }).click();
  const refreshedDialog = marshal.getByRole('dialog', { name: '强制关赛确认' });
  await refreshedDialog.getByRole('checkbox', { name: '未收到停表回执的 2 名选手记为未完赛。' }).check();
  await refreshedDialog.getByRole('checkbox', {
    name: '已停表的 1 名选手记为照片未传齐， 保留停表回执和原因，不计入排名。',
  }).check();
  const submitted = marshal.waitForResponse((res) => isEndRequest(res.request()));
  await refreshedDialog.getByRole('button', { name: '确认强制关赛', exact: true }).click();
  const end = await submitted;
  expect(end.status()).toBe(200);
  const expectedDnfIds = [...preview.not_finished.map((row) => row.run_id), lateRunner.run_id].sort((a, b) => a - b);
  expect([...end.request().postDataJSON().confirm_dnf_run_ids].sort((a, b) => a - b)).toEqual(expectedDnfIds);
  expect(end.request().postDataJSON()).toMatchObject({
    mode: 'FORCE',
    confirm_incomplete_upload_run_ids: [runner.run_id],
  });
  expect(await end.json()).toMatchObject({
    status: 'ENDED',
    dnf_count: 2,
    incomplete_upload_count: 1,
  });
  await check(marshal.getByText('赛事已结束，排行榜已锁定。', { exact: true })).toBeVisible();
  await marshalContext.close();
  console.log('[移动端] 陈旧预览 409 收敛并刷新，核对 2 名未完赛与缺照片名单后强制关赛');

  await check(page.getByRole('region', { name: '赛事信息' }).getByText('已结束', { exact: true })).toBeVisible();
  await check(page.getByRole('complementary', { name: '赛事操作舱' }).getByText('已结束', { exact: true })).toBeVisible();
  await page.goto(web + '/history/' + event);
  await check(page.getByRole('heading', { name: '浏览器整场测试赛' })).toBeVisible();
  console.log('[网页端] 同一页面自动显示已结束，历史详情可打开');
}

async function coordPost(coordUrl, path, body) {
  const response = await fetch(coordUrl + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(response.ok, `coord ${path} failed: ${response.status}`).toBe(true);
  return response.json();
}

async function holdButton(page, button, durationMs = 3250) {
  await button.scrollIntoViewIfNeeded();
  const box = await button.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(durationMs);
  await page.mouse.up();
}

async function runNormalEndToEnd(mobile, web, config) {
  const { basemap_path: basemapPath, photo_path: photoPath, coord_url: coordUrl, survey_points: surveyPoints } = config;
  const webContext = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  const webPage = await webContext.newPage();

  await webPage.goto(web + '/login');
  await webPage.locator('#admin-password').fill(password);
  await webPage.getByRole('button', { name: '登录', exact: true }).click();
  await check(webPage).toHaveURL(/\/events$/);

  await webPage.getByRole('button', { name: '新建赛事' }).click();
  await webPage.locator('#event-name').fill('正常贯通测试赛');
  await webPage.getByLabel('App 管理员 PIN').fill(pin);
  await webPage.locator('input[name="map-mode"][value="IMAGE"]').check();
  await webPage.getByRole('button', { name: '创建草稿' }).click();
  await check(webPage).toHaveURL(/\/events\/\d+$/);
  const eventId = Number(webPage.url().match(/\/events\/(\d+)$/)?.[1]);
  expect(eventId).toBeGreaterThan(0);

  const loginRes = await request('/api/v1/admin/login', { password });
  await request(`/api/v1/events/${eventId}/survey-collections`, {
    batch_id: 'normal-e2e-survey',
    name: '贯通测试采集点',
    points: surveyPoints,
  }, loginRes.token);

  const fileInput = webPage.locator('input[type="file"]').first();
  await fileInput.setInputFiles(basemapPath);
  await webPage.getByRole('button', { name: '上传并启用图片制图' }).click();
  await check(webPage.getByText('底图已上传', { exact: false })).toBeVisible();

  await webPage.getByRole('button', { name: '进入布点与坐标关联' }).click();
  await check(webPage).toHaveURL(new RegExp(`/events/${eventId}/course$`));
  const canvasImg = webPage.getByTestId('image-editor-viewport').locator('img');
  await check(canvasImg).toBeVisible();
  const imgBox = await canvasImg.boundingBox();
  expect(imgBox).not.toBeNull();

  const placeAt = async (kindLabel, fx, fy) => {
    await webPage.getByRole('group', { name: '放置点位类型' }).getByRole('button', { name: kindLabel, exact: true }).click();
    await webPage.mouse.click(imgBox.x + imgBox.width * fx, imgBox.y + imgBox.height * fy);
  };
  await placeAt('起点', 0.18, 0.22);
  await placeAt('打卡点', 0.35, 0.35);
  await placeAt('打卡点', 0.55, 0.45);
  await placeAt('打卡点', 0.72, 0.62);
  await placeAt('终点', 0.85, 0.80);

  const bindings = [
    ['起点真实坐标绑定', '点位 1'],
    ['第 1 点真实坐标绑定', '点位 2'],
    ['第 2 点真实坐标绑定', '点位 3'],
    ['第 3 点真实坐标绑定', '点位 4'],
    ['终点真实坐标绑定', '点位 5'],
  ];
  for (const [label, keyword] of bindings) {
    const select = webPage.getByLabel(label);
    const optionValue = await select.locator('option').evaluateAll((opts, kw) => {
      const hit = opts.find((opt) => (opt.textContent || '').includes(kw));
      return hit ? hit.value : '';
    }, keyword);
    expect(optionValue, `missing survey option for ${label}`).not.toBe('');
    await select.selectOption(optionValue);
  }

  await webPage.getByRole('button', { name: '保存草稿' }).click();
  await check(webPage.getByRole('status').filter({ hasText: '已保存草稿' })).toBeVisible();

  await webPage.goto(`${web}/events/${eventId}`);
  const artifactPanel = webPage.getByRole('region', { name: '产物与发布' });
  await artifactPanel.getByRole('button', { name: '生成整套产物' }).click();
  await check(artifactPanel.getByRole('button', { name: '发布赛事' })).toBeEnabled({ timeout: 30_000 });

  for (const artifactName of ['map_player.png', 'map_staff.png', 'cards.pdf']) {
    const row = artifactPanel.getByRole('listitem').filter({ hasText: artifactName });
    const [download] = await Promise.all([
      webPage.waitForEvent('download'),
      row.getByRole('button', { name: '下载' }).click(),
    ]);
    const savedPath = await download.path();
    expect(savedPath).toBeTruthy();
    expect((await stat(savedPath)).size).toBeGreaterThan(0);
  }

  await artifactPanel.getByRole('button', { name: '发布赛事' }).click();
  await webPage.getByRole('dialog', { name: '确认发布赛事？' }).getByRole('button', { name: '确认发布' }).click();
  const joinCodeLocator = artifactPanel.getByTestId('join-code');
  await check(joinCodeLocator).toBeVisible();
  const joinCode = (await joinCodeLocator.innerText()).trim();
  expect(joinCode).toHaveLength(6);
  console.log(`[网页办赛] 创建图片赛、布点绑坐标、出图下载并发布，赛事码=${joinCode}`);

  const { qr_video_path: qrVideoPath } = await coordPost(coordUrl, '/published', {
    event_id: eventId,
    join_code: joinCode,
  });

  extraBrowser = await chromium.launch({
    channel,
    args: ['--use-fake-device-for-media-stream', '--use-file-for-fake-video-capture=' + qrVideoPath],
  });

  const playerContext = await extraBrowser.newContext({ viewport: { width: 390, height: 844 } });
  await playerContext.grantPermissions(['camera'], { origin: mobile });
  const player = await playerContext.newPage();
  await player.goto(mobile + '/join');
  const normalPlayerScanStart = Date.now();
  await player.getByRole('button', { name: '扫描二维码' }).click();
  await check(player.locator('#join-code')).toHaveValue(joinCode);
  console.log(`[扫码耗时] 正常赛·选手报名: ${Date.now() - normalPlayerScanStart}ms`);
  await player.locator('#player-name').fill('浏览器全流程选手');
  await player.getByRole('button', { name: '报名并进入候赛' }).click();
  await check(player.getByText('候赛中', { exact: true })).toBeVisible();
  const lobbyHeader = await player.getByText(/浏览器全流程选手 · 参赛号 \d+/).innerText();
  const bib = lobbyHeader.match(/参赛号 (\d+)/)?.[1];
  expect(bib).toBeTruthy();
  await coordPost(coordUrl, '/player-joined', { player_name: '浏览器全流程选手', bib });

  const marshalContext = await extraBrowser.newContext({ viewport: { width: 390, height: 844 } });
  await marshalContext.grantPermissions(['camera'], { origin: mobile });
  const marshal = await marshalContext.newPage();
  await marshal.goto(mobile + '/admin/login');
  const normalMarshalScanStart = Date.now();
  await marshal.getByRole('button', { name: '扫描参赛码或草稿采点码', exact: true }).click();
  await check(marshal.locator('#admin-event-ref')).toHaveValue(joinCode);
  console.log(`[扫码耗时] 正常赛·管理员登录: ${Date.now() - normalMarshalScanStart}ms`);
  await marshal.locator('#admin-pin').fill(pin);
  await marshal.getByRole('button', { name: '登录赛事管理' }).click();
  await check(marshal).toHaveURL(/\/monitor$/);

  await coordPost(coordUrl, '/start-waves', {});
  await player.getByRole('button', { name: '开始比赛' }).click();
  await player.getByRole('dialog', { name: /确认起表/ }).getByRole('button', { name: '确认起表' }).click();
  await check(player).toHaveURL(/\/race$/);

  const punchControl = async (point, retake) => {
    await player.evaluate(({ lng, lat }) => {
      localStorage.setItem(
        'CapacitorStorage.orienteering.mock_gps',
        JSON.stringify({ enabled: true, lat, lng, accuracy: 5 }),
      );
    }, point);
    await check(player.getByRole('button', { name: '拍照打卡' })).toBeVisible();
    const [chooser] = await Promise.all([
      player.waitForEvent('filechooser'),
      player.getByRole('button', { name: '拍照打卡' }).click(),
    ]);
    await chooser.setFiles(photoPath);
    if (retake) {
      await check(player.getByRole('button', { name: '重拍' })).toBeVisible();
      const [retakeChooser] = await Promise.all([
        player.waitForEvent('filechooser'),
        player.getByRole('button', { name: '重拍' }).click(),
      ]);
      await retakeChooser.setFiles(photoPath);
    }
    await player.getByRole('button', { name: '确认打卡' }).click();
  };

  await punchControl({ lng: surveyPoints[1].lng_wgs84, lat: surveyPoints[1].lat_wgs84 }, false);
  await punchControl({ lng: surveyPoints[2].lng_wgs84, lat: surveyPoints[2].lat_wgs84 }, true);
  // 浏览器 web 降级时钟在同页 reload 后会重置 performance.now() 与 webBootId（刻意触发待核时），
  // 因此用同上下文新开空白页加载 /race 验证本地持久化恢复，保持正常赛原页单调时钟完整。
  const restoredRace = await playerContext.newPage();
  await restoredRace.goto(mobile + '/race');
  await check(restoredRace).toHaveURL(/\/race$/);
  await check(restoredRace.getByText('已拍 2 / 3 个点位', { exact: false })).toBeVisible();
  const statusItems = restoredRace.getByRole('list', { name: '点位状态' }).getByRole('listitem');
  await check(statusItems.nth(0)).toContainText('已拍');
  await check(statusItems.nth(1)).toContainText('已拍');
  await restoredRace.close();
  await punchControl({ lng: surveyPoints[3].lng_wgs84, lat: surveyPoints[3].lat_wgs84 }, false);

  let putAttemptCount = 0;
  const attemptRoute = '**/api/v1/runs/*/attempts/*';
  await player.route(attemptRoute, async (route) => {
    if (route.request().method() === 'PUT') {
      putAttemptCount += 1;
      if (putAttemptCount >= 3) {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ code: 'SIMULATED_OFFLINE', message: '模拟弱网：第 3 点上传失败' }),
        });
        return;
      }
    }
    await route.continue();
  });

  const stopButton = player.getByRole('button', { name: '完成打卡并停表（长按 3 秒）' });
  await check(stopButton).toBeEnabled();
  const finishIntentRequests = [];
  const trackFinishIntent = (req) => {
    if (req.method() === 'POST' && /\/api\/v1\/runs\/\d+\/finish-intent$/.test(new URL(req.url()).pathname)) {
      finishIntentRequests.push(req);
    }
  };
  player.on('request', trackFinishIntent);
  await holdButton(player, stopButton, 1000);
  await check(player).toHaveURL(/\/race$/);
  expect(finishIntentRequests).toHaveLength(0);
  await check(player.getByText('已收到停表回执', { exact: true })).toHaveCount(0);
  player.off('request', trackFinishIntent);

  await holdButton(player, stopButton);
  await check(player).toHaveURL(/\/upload$/);
  await check(player.getByText('已收到停表回执', { exact: true }).first()).toBeVisible();
  await check(player.getByRole('button', { name: '重试上传' })).toBeVisible();
  await player.reload();
  await check(player).toHaveURL(/\/upload$/);
  await check(player.getByText('已收到停表回执', { exact: true }).first()).toBeVisible();
  await check(player.getByRole('button', { name: '重试上传' })).toBeVisible();

  await marshal.getByRole('navigation', { name: '管理员页面切换' }).getByRole('button', { name: '关赛', exact: true }).click();
  await check(marshal.getByRole('heading', { name: /^已停表但照片未传齐（1）$/ })).toBeVisible();
  await check(marshal.getByText(/浏览器全流程选手 · 参赛号/)).toBeVisible();

  await player.unroute(attemptRoute);
  await player.getByRole('button', { name: '重试上传' }).click();
  const viewResultBtn = player.getByRole('button', { name: '查看成绩' });
  await check(viewResultBtn).toBeVisible({ timeout: 25_000 });
  await viewResultBtn.click();
  await check(player).toHaveURL(/\/result$/);
  await check(player.getByText('成绩有效', { exact: true }).first()).toBeVisible({ timeout: 25_000 });
  await check(player.getByRole('button', { name: '确认成绩' })).toBeVisible({ timeout: 25_000 });
  await player.getByRole('button', { name: '确认成绩' }).click();
  const confirmScoreBtn = player.getByRole('dialog', { name: /确认成绩/ }).getByRole('button', { name: '确认成绩（长按 3 秒）' });
  const confirmRequests = [];
  const trackConfirm = (req) => {
    if (req.method() === 'POST' && /\/api\/v1\/runs\/\d+\/confirm$/.test(new URL(req.url()).pathname)) {
      confirmRequests.push(req);
    }
  };
  player.on('request', trackConfirm);
  await holdButton(player, confirmScoreBtn, 1000);
  expect(confirmRequests).toHaveLength(0);
  await check(player.getByText('已确认成绩，不可撤销。', { exact: true })).toHaveCount(0);
  player.off('request', trackConfirm);

  await holdButton(player, confirmScoreBtn);
  await check(player.getByText('已确认成绩，不可撤销。', { exact: true })).toBeVisible();
  console.log(`[选手端] 扫码候赛（bib=${bib}）→ 三点打卡含重拍 → 长按停表 → 弱网补传 → 长按确认成绩通过`);

  await coordPost(coordUrl, '/player-done', {});
  await marshal.getByRole('button', { name: '刷新关赛预览' }).click();
  await check(marshal.getByRole('heading', { name: /^已停表但照片未传齐/ })).toHaveCount(0);
  const normalEndBtn = marshal.getByRole('button', { name: '正常关赛', exact: true });
  await check(normalEndBtn).toBeEnabled({ timeout: 20_000 });
  await normalEndBtn.click();
  await marshal.getByRole('dialog', { name: '正常关赛确认' }).getByRole('button', { name: '确认正常关赛', exact: true }).click();
  await check(marshal.getByText('赛事已结束，排行榜已锁定。', { exact: true })).toBeVisible();
  await marshal.getByRole('button', { name: '查看锁定排行榜', exact: true }).click();
  await check(marshal.getByText('已锁定', { exact: true })).toBeVisible();
  await check(marshal.getByRole('listitem').filter({ hasText: /· 参赛号/ })).toHaveCount(12);

  await webPage.goto(web + '/history');
  const historyLink = webPage.getByRole('link', { name: '正常贯通测试赛', exact: true });
  await check(historyLink).toBeVisible();
  await historyLink.click();
  await check(webPage).toHaveURL(new RegExp(`/history/${eventId}$`));
  await check(webPage.getByText('12 / 12', { exact: true })).toBeVisible();
  const boardRow = webPage.locator('tbody tr').filter({ hasText: '浏览器全流程选手' }).filter({ hasText: bib });
  await check(boardRow).toHaveCount(1);
  console.log(`[历史对账] 正常关赛锁榜 12 人，网页历史列表进入详情并核对 bib=${bib} 入榜`);

  await playerContext.close();
  await marshalContext.close();
  await webContext.close();
}

async function runAbandonFlow(mobile) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const player = await context.newPage();
  await player.goto(mobile + '/join');
  await player.locator('#join-code').fill(code);
  await player.getByRole('button', { name: '查询赛事' }).click();
  await player.locator('#player-name').fill('退赛测试选手');
  await player.getByRole('button', { name: '报名并进入候赛' }).click();
  await check(player.getByText('候赛中', { exact: true })).toBeVisible();

  await player.getByRole('button', { name: '开始比赛' }).click();
  await player.getByRole('dialog', { name: /确认起表/ }).getByRole('button', { name: '确认起表' }).click();
  await check(player).toHaveURL(/\/race$/);

  const abandonBtn = player.getByRole('button', { name: '放弃比赛（长按 3 秒）' });
  await holdButton(player, abandonBtn, 3300);
  await check(player).toHaveURL(/\/upload$/);
  await check(player.getByRole('heading', { name: '已弃权', exact: true })).toBeVisible();
  await player.getByRole('button', { name: '查看成绩' }).click();
  await check(player).toHaveURL(/\/result$/);
  await check(player.getByText('已弃权', { exact: true }).first()).toBeVisible();

  const storedBeforeExit = await player.evaluate(() => localStorage.getItem('CapacitorStorage.orienteering.race.state'));
  expect(storedBeforeExit).not.toBeNull();
  await player.getByRole('button', { name: '重跑或退出比赛' }).click();
  const exitDialog = player.getByRole('dialog', { name: '确认重跑或退出比赛？' });
  await holdButton(player, exitDialog.getByRole('button', { name: '确认退出（长按 3 秒）' }), 3300);
  await check(player).toHaveURL(/\/join$/);

  const storedAfterExit = await player.evaluate(() => localStorage.getItem('CapacitorStorage.orienteering.race.state'));
  expect(storedAfterExit).toBeNull();
  await player.locator('#join-code').fill(code);
  await player.getByRole('button', { name: '查询赛事' }).click();
  await player.locator('#player-name').fill('退赛重报选手');
  await player.getByRole('button', { name: '报名并进入候赛' }).click();
  await check(player.getByText('候赛中', { exact: true })).toBeVisible();
  await context.close();
}

try {
  const mobile = await startFrontend('mobile');
  browser = await chromium.launch({
    channel,
    args: video ? ['--use-fake-device-for-media-stream', '--use-file-for-fake-video-capture=' + video] : [],
  });
  if (abandon) {
    await runAbandonFlow(mobile);
  } else if (normal) {
    await runNormalEndToEnd(mobile, await startFrontend('web'), JSON.parse(normal));
  } else if (mixed) {
    await administerMixedRace(mobile, JSON.parse(mixed));
  } else {
    await verifyBrowserRace(mobile, await startFrontend('web'));
  }
} finally {
  await extraBrowser?.close();
  await browser?.close();
  for (const server of servers.reverse()) await server.close();
}
