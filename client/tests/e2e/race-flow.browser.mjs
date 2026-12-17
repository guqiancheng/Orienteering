import { createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { createServer } from 'vite';

const { RACE_BACKEND: backend, RACE_EVENT: event, RACE_CODE: code, RACE_PIN: pin,
  RACE_QR_VIDEO: video, RACE_WEB_PASSWORD: password, RACE_BROWSER_CHANNEL: channel,
  RACE_BROWSER_TEMP: tempDir, RACE_MIXED: mixed } = process.env;
const eventApi = '/api/v1/events/' + event;
const check = expect.configure({ timeout: 15_000 });
const servers = [];
let browser;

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

async function administerMixedRace(mobile, { appeal, dnf }) {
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

  await openEnd();
  const dnfHeading = marshal.getByRole('heading', { name: /^未收到停表回执 · 强制关赛记为未完赛（1）$/ });
  await check(dnfHeading).toBeVisible();
  const dnfList = dnfHeading.locator('..').getByRole('listitem');
  await check(dnfList).toHaveCount(1);
  await check(dnfList.getByText(`${dnf.player_name} · 参赛号 ${dnf.bib}`, { exact: true })).toBeVisible();
  await check(marshal.getByRole('heading', { name: /^待处理申诉 · 强制关赛维持原判/ })).toHaveCount(0);
  await check(marshal.getByRole('button', { name: '正常关赛', exact: true })).toBeDisabled();
  await marshal.getByRole('button', { name: '强制关赛', exact: true }).click();

  const dialog = marshal.getByRole('dialog', { name: '强制关赛确认' });
  const confirmEnd = dialog.getByRole('button', { name: '确认强制关赛', exact: true });
  const confirmDnf = dialog.getByRole('checkbox', { name: '未收到停表回执的 1 名选手记为未完赛。' });
  const isEndRequest = (request) => request.method() === 'POST' && new URL(request.url()).pathname === eventApi + '/end';
  const endRequests = [];
  marshal.on('request', (request) => { if (isEndRequest(request)) endRequests.push(request); });
  await check(confirmDnf).not.toBeChecked();
  await confirmEnd.click();
  await check(dialog.getByText('请核对受影响的选手，逐项勾选确认后再强制关赛。', { exact: true })).toBeVisible();
  expect(endRequests).toHaveLength(0);

  await confirmDnf.check();
  const submitted = marshal.waitForResponse((response) => isEndRequest(response.request()));
  await confirmEnd.click();
  const end = await submitted;
  expect(end.status()).toBe(200);
  expect(end.request().postDataJSON()).toMatchObject({ mode: 'FORCE', confirm_dnf_run_ids: [dnf.run_id] });
  expect(await end.json()).toMatchObject({ status: 'ENDED', dnf_count: 1 });
  await check(marshal.getByText('赛事已结束，排行榜已锁定。', { exact: true })).toBeVisible();
  await marshal.getByRole('button', { name: '查看锁定排行榜', exact: true }).click();
  await check(marshal.getByText('已锁定', { exact: true })).toBeVisible();
  const entries = marshal.getByRole('listitem').filter({ hasText: /· 参赛号/ });
  await check(entries).toHaveCount(8);
  await check(entries.filter({ hasText: appeal.player_name })).toHaveCount(0);
  await check(entries.filter({ hasText: dnf.player_name })).toHaveCount(0);
  await context.close();
  console.log('[混合赛管理员] 界面驳回申诉、核对未完赛名单，勾选后强制关赛，榜单锁定 8 人');
}

async function verifyBrowserRace(mobile, web) {
  const playerContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await playerContext.grantPermissions(['camera'], { origin: mobile });
  const player = await playerContext.newPage();
  await player.goto(mobile + '/join');
  await player.getByRole('button', { name: '扫描二维码' }).click();
  await check(player.locator('#join-code')).toHaveValue(code);
  await player.locator('#player-name').fill('扫码测试选手');
  await player.getByRole('button', { name: '报名并进入候赛' }).click();
  await check(player.getByText('候赛中', { exact: true })).toBeVisible();
  await playerContext.close();
  console.log('[移动端] 正式赛事码解码通过，选手报名进入候赛');

  const marshalContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await marshalContext.grantPermissions(['camera'], { origin: mobile });
  const marshal = await marshalContext.newPage();
  await marshal.goto(mobile + '/admin/login');
  await marshal.getByRole('button', { name: '扫描参赛码或草稿采点码', exact: true }).click();
  await check(marshal.locator('#admin-event-ref')).toHaveValue(code);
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
  console.log('[网页端] 冲线/核验完成/成绩有效=3/2/1，缺照片选手只计冲线');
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
  const submitted = marshal.waitForResponse((res) => isEndRequest(res.request()));
  await confirmEnd.click();
  const end = await submitted;
  expect(end.status()).toBe(200);
  expect(end.request().postDataJSON()).toMatchObject({
    mode: 'FORCE',
    expected_state_version: preview.state_version,
    confirm_dnf_run_ids: preview.not_finished.map((row) => row.run_id),
    confirm_incomplete_upload_run_ids: [runner.run_id],
  });
  expect(await end.json()).toMatchObject({
    status: 'ENDED',
    dnf_count: 1,
    incomplete_upload_count: 1,
  });
  await check(marshal.getByText('赛事已结束，排行榜已锁定。', { exact: true })).toBeVisible();
  await marshalContext.close();
  console.log('[移动端] 管理员界面核对未完赛与缺照片名单后强制关赛');

  await check(page.getByRole('region', { name: '赛事信息' }).getByText('已结束', { exact: true })).toBeVisible();
  await check(page.getByRole('complementary', { name: '赛事操作舱' }).getByText('已结束', { exact: true })).toBeVisible();
  await page.goto(web + '/history/' + event);
  await check(page.getByRole('heading', { name: '浏览器整场测试赛' })).toBeVisible();
  console.log('[网页端] 同一页面自动显示已结束，历史详情可打开');
}

try {
  const mobile = await startFrontend('mobile');
  browser = await chromium.launch({
    channel,
    args: video ? ['--use-fake-device-for-media-stream', '--use-file-for-fake-video-capture=' + video] : [],
  });
  if (mixed) {
    await administerMixedRace(mobile, JSON.parse(mixed));
  } else {
    await verifyBrowserRace(mobile, await startFrontend('web'));
  }
} finally {
  await browser?.close();
  for (const server of servers.reverse()) await server.close();
}
