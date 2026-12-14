import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';

// 接口全部由本文件拦截，不依赖后端；未拦截的请求会因代理目标为空而失败，用于暴露意外调用。
const base = process.env.SCAN_URL ?? 'http://127.0.0.1:15474';
const channel = process.env.REVIEW_BROWSER_CHANNEL ?? 'msedge';
const errorBody = { code: 'NOT_FOUND', message: '隔离测试占位响应' };

const preview = (page) =>
  page.evaluate(() => {
    const video = document.querySelector('[role=dialog] video');
    if (!video || !video.srcObject) return null;
    const tracks = video.srcObject.getVideoTracks();
    return {
      ready: video.readyState,
      paused: video.paused,
      width: video.videoWidth,
      height: video.videoHeight,
      trackStates: tracks.map((track) => track.readyState),
    };
  });

const wait = async (predicate, label) => {
  for (let attempt = 0; attempt < 400; attempt++) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw Error(`等待超时：${label}`);
};

const livePreview = (page) =>
  wait(async () => {
    const state = await preview(page);
    return state && !state.paused && state.width > 0 && state.trackStates.includes('live')
      ? state
      : null;
  }, '取景画面');

// 只建立等待，不在此处阻塞；由调用方在触发操作后再等待结果。
const captureRequest = (page, pattern, label) =>
  page.waitForRequest(pattern, { timeout: 8000 }).catch(() => {
    throw Error(`未发起${label}，地址：${page.url()}`);
  });

const open = async (page, path, buttonName) => {
  await page.goto(`${base}${path}`);
  await page.getByRole('button', { name: buttonName }).click();
  await page.getByRole('dialog').waitFor();
};

const markTrack = (page) =>
  page.evaluate(() => {
    window.__scanTrack = document.querySelector('[role=dialog] video').srcObject.getVideoTracks()[0];
  });

const close = async (page) => {
  await page.getByRole('dialog').getByRole('button', { name: '关闭' }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
};

// 解码循环每帧都把视频画到 canvas；让绘制抛错，模拟启动成功后的终止型帧错误。
const injectFrameFailure = (page) =>
  page.evaluate(() => {
    const original = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = () => {
      throw new DOMException('注入的帧读取失败', 'InvalidStateError');
    };
    window.__restoreDrawImage = () => {
      CanvasRenderingContext2D.prototype.drawImage = original;
    };
  });

const frameFailureRecovery = async (page, path, buttonName) => {
  await open(page, path, buttonName);
  await livePreview(page);
  await markTrack(page);
  await injectFrameFailure(page);
  await page.getByRole('alert').filter({ hasText: '相机不可用' }).waitFor();
  assert.equal(await page.getByText('正在扫描').count(), 0, '帧错误后不应继续显示正在扫描');
  await wait(
    () => page.evaluate(() => window.__scanTrack.readyState === 'ended'),
    '帧错误后视频轨结束',
  );
  await page.evaluate(() => window.__restoreDrawImage());
  await close(page);
  await page.getByRole('button', { name: buttonName }).click();
  await livePreview(page);
  assert.equal(await page.getByRole('alert').count(), 0, '重开后取景正常不应保留错误提示');
  await close(page);
};

const run = async (name, fn) => {
  await fn();
  console.log(`PASS ${name}`);
};

// 已授权：模拟摄像头直接可用。
const grantedBrowser = await chromium.launch({
  channel,
  args: ['--use-fake-device-for-media-stream'],
});
try {
  const context = await grantedBrowser.newContext({ viewport: { width: 390, height: 844 } });
  await context.grantPermissions(['camera'], { origin: base });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await run('报名扫码：弹窗内取景挂载后出画面', async () => {
    await open(page, '/join', '扫描二维码');
    const state = await livePreview(page);
    assert.ok(state.width > 0 && state.height > 0, '取景应有实际画面尺寸');
    assert.equal(await page.getByRole('alert').count(), 0, '预览正常时不应提示相机不可用');
  });

  await run('报名扫码：关闭释放相机，重开恢复预览', async () => {
    await markTrack(page);
    await close(page);
    await wait(
      () => page.evaluate(() => window.__scanTrack.readyState === 'ended'),
      '关闭后视频轨结束',
    );
    await page.getByRole('button', { name: '扫描二维码' }).click();
    await livePreview(page);
    await close(page);
  });

  await run('报名扫码：启动后帧错误提示相机不可用，关闭重开恢复预览', async () => {
    await frameFailureRecovery(page, '/join', '扫描二维码');
  });

  await run('报名手输赛事码：仍发起赛事查询', async () => {
    const request = captureRequest(page, '**/api/v1/events/by-code/A7C3K4', '赛事查询');
    await page.route('**/api/v1/events/by-code/**', (route) =>
      route.fulfill({ status: 404, json: errorBody }),
    );
    await page.locator('#join-code').fill('A7C3K4');
    await page.getByRole('button', { name: '查询赛事' }).click();
    assert.equal((await request).method(), 'GET');
  });

  await run('接管扫码：弹窗内取景出画面', async () => {
    await open(page, '/settings', '扫描接管二维码');
    await livePreview(page);
    assert.equal(await page.getByRole('alert').count(), 0);
    await close(page);
  });

  await run('接管扫码：启动后帧错误提示相机不可用，关闭重开恢复预览', async () => {
    await frameFailureRecovery(page, '/settings', '扫描接管二维码');
  });

  await run('接管手输取回码：仍发起领用请求', async () => {
    const request = captureRequest(page, '**/api/v1/takeover/redeem', '领用请求');
    await page.route('**/api/v1/takeover/redeem', (route) =>
      route.fulfill({ status: 404, json: errorBody }),
    );
    await page.locator('#takeover-code').fill('123456');
    await page.getByRole('button', { name: '领用参赛记录' }).click();
    const received = await request;
    assert.equal(received.method(), 'POST');
    const body = received.postDataJSON();
    assert.equal(body.code, '123456');
    assert.ok(body.device_id, '领用请求应携带设备标识');
  });

  assert.deepEqual(pageErrors, [], '不应出现未捕获的页面错误');
} finally {
  await grantedBrowser.close();
}

// 拒绝授权：不授予相机权限，浏览器直接拒绝视频流请求。
const deniedBrowser = await chromium.launch({ channel });
try {
  const context = await deniedBrowser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await run('拒绝授权：提示相机不可用且不启动取景', async () => {
    await open(page, '/join', '扫描二维码');
    await page.getByRole('alert').filter({ hasText: '相机不可用' }).waitFor();
    assert.equal(await preview(page), null, '拒绝后不应保留视频流');
  });

  await run('拒绝授权：关闭重开可再次发起授权', async () => {
    await close(page);
    await open(page, '/join', '扫描二维码');
    await page.getByRole('alert').filter({ hasText: '相机不可用' }).waitFor();
    assert.equal(await preview(page), null);
  });

  assert.deepEqual(pageErrors, [], '拒绝授权不应产生未捕获的页面错误');
} finally {
  await deniedBrowser.close();
}
