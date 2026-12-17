import { dirname, join } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { createServer } from 'vite';

const { RACE_BACKEND: backend, RACE_EVENT: event, RACE_CODE: code, RACE_PIN: pin,
  RACE_QR_VIDEO: video, RACE_WEB_PASSWORD: password, RACE_BROWSER_CHANNEL: channel } = process.env;
const eventApi = '/api/v1/events/' + event;
const check = expect.configure({ timeout: 15_000 });
const servers = [];
let browser;

async function startFrontend(target, port) {
  process.env.VITE_TARGET = target;
  process.env.VITE_API_PROXY_TARGET = backend;
  const server = await createServer({
    cacheDir: join(dirname(video), '.vite-' + target),
    server: { host: '127.0.0.1', port, hmr: false },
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

try {
  const mobile = await startFrontend('mobile', 18691);
  const web = await startFrontend('web', 18692);
  browser = await chromium.launch({
    channel,
    args: ['--use-fake-device-for-media-stream', '--use-file-for-fake-video-capture=' + video],
  });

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
  await marshalContext.close();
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
  const end = await request(eventApi + '/end', {
    mode: 'FORCE',
    expected_state_version: preview.state_version,
    confirm_dnf_run_ids: preview.not_finished.map((row) => row.run_id),
    confirm_incomplete_upload_run_ids: preview.incomplete_upload.map((row) => row.run_id),
  }, session.admin_token);
  expect(end.status).toBe('ENDED');
  await check(page.getByRole('region', { name: '赛事信息' }).getByText('已结束', { exact: true })).toBeVisible();
  await check(page.getByRole('complementary', { name: '赛事操作舱' }).getByText('已结束', { exact: true })).toBeVisible();
  await page.goto(web + '/history/' + event);
  await check(page.getByRole('heading', { name: '浏览器整场测试赛' })).toBeVisible();
  console.log('[网页端] 同一页面自动显示已结束，历史详情可打开');
} finally {
  await browser?.close();
  for (const server of servers.reverse()) await server.close();
}
