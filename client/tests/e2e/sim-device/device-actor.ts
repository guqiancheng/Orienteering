/**
 * Real UI actions on one Android SIM WebView page (Playwright over target-PID CDP).
 * Selectors match the production mobile pages; nothing bypasses the app's real
 * permissions, camera/QR decoding, persistence, upload queue or native service.
 */
import type { Locator, Page } from '@playwright/test';
import { mediaCounters, setMediaInputs } from './device-input.ts';

/** Check the actual mixed rows rendered by the existing web history page. */
export async function verifyMixedBadges(eventId: number, password: string, screenshot: string): Promise<void> {
  const { createServer } = await import('vite');
  const { chromium } = await import('@playwright/test');
  const server = await createServer({
    mode: 'web', logLevel: 'error',
    server: { host: '127.0.0.1', port: 15663, strictPort: true,
      proxy: { '/api': { target: 'http://127.0.0.1:18663', changeOrigin: true } } },
  });
  try {
    await server.listen();
    const browser = await chromium.launch({headless:true});
    try {
      const page = await browser.newPage({baseURL:'http://127.0.0.1:15663'});
      await page.goto('/login');
      await page.locator('#admin-password').fill(password);
      await page.getByRole('button', {name:'登录', exact:true}).click();
      await page.waitForURL('**/events');
      await page.goto('/history/' + eventId);
      for (const [name, badge] of [['队员甲','队员模式'], ['轻量乙','轻量模式']]) {
        const row = page.locator('tr').filter({hasText:name}).filter({hasText:badge}).first();
        await row.getByText(badge, {exact:true}).waitFor({state:'visible'});
      }
      await page.screenshot({path:screenshot});
    } finally { await browser.close(); }
  } finally { await server.close(); }
}


export const APP_ORIGIN = 'http://localhost';
const DEFAULT_TIMEOUT = 30_000;

async function visible(locator: Locator, timeout = DEFAULT_TIMEOUT): Promise<Locator> {
  await locator.first().waitFor({ state: 'visible', timeout });
  return locator.first();
}

async function gotoPath(page: Page, route: string): Promise<void> {
  await page.goto(`${APP_ORIGIN}${route}`);
  await page.waitForLoadState('domcontentloaded');
}

export async function configureServer(page: Page, serverUrl: string): Promise<void> {
  await gotoPath(page, '/settings');
  const input = page.locator('#server-url');
  await visible(input);
  await input.fill(serverUrl);
  await page.getByRole('button', { name: '保存地址', exact: true }).click();
  await visible(page.getByText('服务器地址已保存'));
  await gotoPath(page, '/join');
  await visible(page.getByRole('heading', { name: '扫码或输入赛事码' }));
}

export async function scanJoinQr(page: Page, qrDataUrl: string): Promise<string> {
  await setMediaInputs(page, { qrDataUrl });
  await page.getByRole('button', { name: '扫描二维码', exact: true }).click();
  await visible(page.getByRole('dialog', { name: '扫描赛事二维码' }));
  await page.waitForFunction(() => {
    const input = document.querySelector('#join-code') as HTMLInputElement | null;
    return Boolean(input && input.value && input.value.length === 6);
  }, undefined, { timeout: 30_000 });
  await page.getByRole('dialog', { name: '扫描赛事二维码' }).waitFor({ state: 'hidden', timeout: 15_000 }).catch(() => undefined);
  const code = await page.locator('#join-code').inputValue();
  const counters = await mediaCounters(page);
  if (counters.scans < 1) throw new Error('Expected real scanner getUserMedia scan counter >= 1');
  return code;
}

export async function lookupJoinCode(page: Page, code: string): Promise<void> {
  const input = page.locator('#join-code');
  await visible(input);
  await input.fill(code);
  await page.getByRole('button', { name: '查询赛事', exact: true }).click();
}

export async function completeJoin(page: Page, name?: string): Promise<void> {
  const nameInput = page.locator('#player-name');
  await visible(nameInput, 25_000);
  const readonly = await nameInput.getAttribute('readonly');
  if (!readonly && name !== undefined) await nameInput.fill(name);
  const memberJoin = page.getByRole('button', { name: '以队员模式报名并进入候赛', exact: true });
  const lightJoin = page.getByRole('button', { name: '报名并进入候赛', exact: true });
  if (await memberJoin.isVisible().catch(() => false)) {
    await memberJoin.click();
  } else {
    await lightJoin.click();
  }
  await page.waitForURL(/\/lobby$/, { timeout: 30_000 });
  await visible(page.getByRole('heading', { name: '等候出发' }));
}

export async function joinLightweight(page: Page, code: string, name: string): Promise<void> {
  await lookupJoinCode(page, code);
  await completeJoin(page, name);
}

export async function joinMemberFromCurrentSession(page: Page, code: string): Promise<void> {
  await lookupJoinCode(page, code);
  await completeJoin(page);
}

export async function loginAthlete(page: Page, memberCode: string, pin: string): Promise<void> {
  await gotoPath(page, '/athlete/login');
  await visible(page.locator('#athlete-member-code')).then((el) => el.fill(memberCode));
  await page.locator('#athlete-pin').fill(pin);
  await page.getByRole('button', { name: '登录队员模式', exact: true }).click();
  await page.waitForURL(/\/hub$/, { timeout: 30_000 });
  await visible(page.getByText('当前登录队员'));
}

export async function startOrContinueRun(page: Page): Promise<void> {
  await visible(page.getByRole('heading', { name: '等候出发' }));
  const continueButton = page.getByRole('button', { name: '继续比赛', exact: true });
  if (await continueButton.isVisible().catch(() => false)) {
    await continueButton.click();
  } else {
    await page.getByRole('button', { name: '开始比赛', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: /确认起表/ });
    await visible(dialog);
    await dialog.getByRole('button', { name: '确认起表', exact: true }).click();
  }
  await page.waitForURL(/\/race$/, { timeout: 40_000 });
  await visible(page.getByRole('heading', { name: /第 \d+ 点/ }), 40_000);
}

export async function captureCheckpoint(page: Page, seq: number, jpegDataUrl: string): Promise<void> {
  await setMediaInputs(page, { jpegDataUrl });
  const capture = page.getByRole('button', { name: /^(拍照打卡|重拍本点)$/ });
  await visible(capture);
  await capture.click();
  await visible(page.getByRole('heading', { name: `第 ${seq} 点照片` }));
  const confirm = page.getByRole('button', { name: '确认打卡', exact: true });
  await visible(confirm);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await confirm.isEnabled()) break;
    await page.waitForTimeout(150);
  }
  await confirm.click();
  await page.getByRole('heading', { name: `第 ${seq} 点照片` }).waitFor({ state: 'hidden', timeout: 25_000 });
  const counters = await mediaCounters(page);
  if (counters.captures < seq) {
    throw new Error(`Expected camera capture counter >= ${seq}, got ${counters.captures}`);
  }
}

export async function pressHold(page: Page, buttonName: string, holdMs = 3300): Promise<void> {
  const button = page.getByRole('button', { name: buttonName });
  await visible(button);
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (await button.isEnabled()) break;
    await page.waitForTimeout(150);
  }
  await button.scrollIntoViewIfNeeded();
  const box = await button.boundingBox();
  if (!box) throw new Error(`No bounding box for hold button ${buttonName}`);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(holdMs);
  await page.mouse.up();
}

export async function finishRun(page: Page, totalPoints: number): Promise<void> {
  await pressHold(page, '完成打卡并停表（长按 3 秒）');
  await page.waitForURL(/\/upload$/, { timeout: 30_000 });
  await visible(page.getByRole('heading', { name: '已停表', exact: true }).first());
  await waitUploadReceiptAndPhotos(page, totalPoints);
  const counters = await mediaCounters(page);
  if (counters.captures < totalPoints) {
    throw new Error(`Camera capture count ${counters.captures} below ${totalPoints}`);
  }
}

export async function abandonRun(page: Page): Promise<void> {
  await pressHold(page, '放弃比赛（长按 3 秒）');
  await page.waitForURL(/\/upload$/, { timeout: 30_000 });
  await visible(page.getByRole('heading', { name: '已弃权', exact: true }).first());
}

export async function waitUploadReceiptAndPhotos(page: Page, expectedPhotos: number): Promise<void> {
  await visible(page.getByRole('heading', { name: '已收到停表回执' }), 40_000);
  const dlText = await page.locator('dl').first().innerText();
  if (!dlText.includes('0 张')) {
    // Wait for pending photo count to settle to 0 after the queue drains.
    await page.waitForFunction(
      () => {
        const text = document.body.innerText;
        const match = text.match(/待补传照片\s*(\d+)\s*张/);
        return Boolean(match && match[1] === '0');
      },
      undefined,
      { timeout: 60_000 },
    );
  }
  if (expectedPhotos > 0) {
    const uploadHeadings = await page.locator('h2').allInnerTexts();
    const uploaded = uploadHeadings.some((text) => text.replace(/\s+/g, '') === `${expectedPhotos}/${expectedPhotos}`);
    if (!uploaded) {
      throw new Error(`Photo upload progress did not reach ${expectedPhotos}/${expectedPhotos}: ${uploadHeadings.join(' | ')}`);
    }
  }
}

export async function openResultPage(page: Page): Promise<void> {
  const resultButton = page.getByRole('button', { name: '查看成绩', exact: true });
  if (await resultButton.isVisible().catch(() => false)) {
    await resultButton.click();
  } else {
    await gotoPath(page, '/result');
  }
  await page.waitForURL(/\/result$/, { timeout: 20_000 });
}

export async function redeemTakeoverCode(page: Page, code: string): Promise<void> {
  await gotoPath(page, '/settings');
  const input = page.locator('#takeover-code');
  await visible(input);
  await input.fill(code);
  await page.getByRole('button', { name: '领用参赛记录', exact: true }).click();
  await visible(page.getByText(/本机已接管参赛记录/), 25_000);
  await page.getByRole('status').getByRole('button', { name: '进入候赛', exact: true }).click();
  await page.waitForURL(/\/lobby$/, { timeout: 25_000 });
  await visible(page.getByRole('heading', { name: '等候出发' }));
}

export async function scanTakeoverQr(page: Page, qrDataUrl: string): Promise<string> {
  await gotoPath(page, '/settings');
  await setMediaInputs(page, { qrDataUrl });
  await page.getByRole('button', { name: '扫描接管二维码', exact: true }).click();
  await page.waitForFunction(() => {
    const input = document.querySelector('#takeover-code') as HTMLInputElement | null;
    return Boolean(input && input.value.length === 6);
  }, undefined, { timeout: 30_000 });
  const counters = await mediaCounters(page);
  if (counters.scans < 1) throw new Error('Expected scanner scan counter >= 1 for takeover QR');
  return page.locator('#takeover-code').inputValue();
}

export async function returnToMemberHubFromLobby(page: Page): Promise<void> {
  await visible(page.getByRole('heading', { name: '等候出发' }));
  await page.getByRole('button', { name: '返回队员主页', exact: true }).click();
  await page.waitForURL(/\/hub$/, { timeout: 25_000 });
  await visible(page.getByText('当前登录队员'));
}

export async function logoutAthlete(page: Page): Promise<void> {
  await gotoPath(page, '/hub');
  await visible(page.getByText('当前登录队员'));
  await page.getByRole('button', { name: '退出队员模式', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '退出队员模式' });
  await visible(dialog);
  await dialog.getByRole('button', { name: '确认退出队员模式', exact: true }).click();
  await visible(page.getByRole('heading', { name: '扫码或输入赛事码' }), 25_000);
}

export async function startTrainingCourse(page: Page, eventName: string): Promise<void> {
  await gotoPath(page, '/hub');
  await visible(page.getByText('当前登录队员'));
  await page.getByRole('button', { name: '训练库', exact: true }).click();
  await page.waitForURL(/\/training/, { timeout: 25_000 });
  const card = page.locator('section[aria-label="训练课程列表"] > *').filter({ hasText: eventName }).first();
  await visible(card, 30_000);
  await card.getByRole('button', { name: '开始训练', exact: true }).click();
  await page.waitForURL(/\/training\/run$/, { timeout: 40_000 });
  await visible(page.getByRole('heading', { name: '纯纸质图训练' }), 30_000);
  await visible(page.getByRole('button', { name: 'GPS 打卡', exact: true }), 30_000);
}

export async function trainingPunch(page: Page, expectedSeq: number): Promise<void> {
  const button = page.getByRole('button', { name: /^GPS (打卡|补打本点)$/ });
  await visible(button);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await button.isEnabled()) break;
    await page.waitForTimeout(150);
  }
  await button.click();
  await visible(page.getByText(new RegExp(`第 ${expectedSeq} 点 GPS 打卡已记录`)), 20_000);
}

export async function trainingNextPoint(page: Page, nextSeq: number): Promise<void> {
  const heading = page.getByRole('heading', { name: `第 ${nextSeq} 点`, exact: true });
  if (await heading.isVisible().catch(() => false)) return;
  const next = page.getByRole('button', { name: '下一个打卡点' });
  if (await next.isEnabled().catch(() => false)) {
    await next.click();
  }
  await visible(heading, 15_000);
}

export async function finishTraining(page: Page): Promise<void> {
  await pressHold(page, '完成训练并停表（长按 3 秒）');
  // Fast auto-upload may move /training/upload -> /training/result before URL polling observes upload.
  await visible(page.getByText('逐点判定'), 60_000);
}

export async function waitTrainingResult(page: Page): Promise<void> {
  await visible(page.getByText('逐点判定'), 30_000);
}
