import { expect, type Page } from '@playwright/test';
import { ADMIN_PASSWORD } from '../v2-pre-device-gates.fixtures';
import { type Actor, finishRace, hold, punchControl } from './browser-device';
import { mobile, web } from './observations';

export { finishRace, hold, punchControl };

export async function loginWebAdmin(actor: Actor, options: { wrongFirst?: boolean } = {}) {
  const { page } = actor;
  await page.goto(`${web}/login`);
  if (options.wrongFirst) {
    await page.locator('#admin-password').fill('definitely-wrong-password');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.locator('#admin-password-error')).not.toBeEmpty();
    await expect(page).toHaveURL(/\/login$/);
  }
  await page.locator('#admin-password').fill(ADMIN_PASSWORD);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForURL('**/events', { timeout: 30_000 });
}

export async function loginEventAdmin(
  actor: Actor,
  options: { ref: string; pin: string; wrongPinFirst?: boolean },
) {
  const { page } = actor;
  await page.goto(`${mobile}/admin/login`);
  await page.locator('#admin-event-ref').fill(options.ref);
  if (options.wrongPinFirst) {
    await page.locator('#admin-pin').fill('9999');
    await page.getByRole('button', { name: /^(登录赛事管理|正在登录…)$/ }).click();
    await expect(page.locator('#admin-pin-error')).not.toBeEmpty({ timeout: 15_000 });
    await expect(page).toHaveURL(/\/admin\/login$/);
  }
  await page.locator('#admin-pin').fill(options.pin);
  await page.getByRole('button', { name: /^(登录赛事管理|正在登录…)$/ }).click();
  await page.waitForURL(/\/admin\/events\/\d+\//, { timeout: 30_000 });
}

export async function openEventAdmin(actor: Actor, path: string) {
  await actor.page.goto(`${mobile}${path}`);
  await expect(actor.page.getByRole('heading').first()).toBeVisible({ timeout: 20_000 });
}

export async function loginAthlete(actor: Actor, memberCode: string, pin: string) {
  const { page } = actor;
  await page.goto(`${mobile}/athlete/login`);
  await page.locator('#athlete-member-code').fill(memberCode);
  await page.locator('#athlete-pin').fill(pin);
  await page.getByRole('button', { name: /^(登录队员模式|正在登录…)$/ }).click();
  await page.waitForURL('**/hub', { timeout: 30_000 });
}

export async function logoutMember(actor: Actor) {
  const { page } = actor;
  await page.goto(`${mobile}/settings`);
  await page.getByRole('button', { name: '退出队员模式', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: /^(确认退出队员模式|正在退出…)$/ }).click();
  await page.waitForURL('**/join', { timeout: 30_000 });
}

export async function switchServer(actor: Actor, url: string | null) {
  const { page } = actor;
  await page.goto(`${mobile}/settings`);
  if (url === null) {
    await page.getByRole('button', { name: /^(恢复默认|恢复中…)$/ }).click();
    await expect(page.getByText('已恢复为默认地址，后续请求将使用默认地址。')).toBeVisible({ timeout: 15_000 });
    return;
  }
  await page.locator('#server-url').fill(url);
  await page.getByRole('button', { name: /^(保存地址|保存中…)$/ }).click();
  await expect(page.getByText('服务器地址已保存，后续请求将使用该地址。')).toBeVisible({ timeout: 15_000 });
}

/** Real QR decode: the page opens the camera and decodes the actual join QR video. */
export async function scanJoinQr(actor: Actor, expectedCode: string) {
  const { page } = actor;
  await page.goto(`${mobile}/join`);
  await page.getByRole('button', { name: '扫描二维码' }).click();
  const input = page.locator('#join-code');
  await expect(input).toHaveValue(expectedCode, { timeout: 30_000 });
  await expect(page.getByRole('dialog')).toBeHidden({ timeout: 20_000 });
  await expect(page.getByRole('button', { name: /^(报名并进入候赛|以队员模式报名并进入候赛)$/ }))
    .toBeVisible({ timeout: 20_000 });
}

export async function joinByCode(actor: Actor, code: string) {
  const { page } = actor;
  await page.goto(`${mobile}/join`);
  await page.locator('#join-code').fill(code);
  await page.getByRole('button', { name: '查询赛事' }).click();
  await expect(page.getByRole('button', { name: /^(报名并进入候赛|以队员模式报名并进入候赛)$/ }))
    .toBeVisible({ timeout: 20_000 });
}

export async function joinAsMember(actor: Actor, name: string, memberCode: string) {
  const { page } = actor;
  await expect(page.getByText(`队员模式：${name}（${memberCode}）`)).toBeVisible();
  await expect(page.locator('#player-name')).toHaveValue(name);
  await page.getByRole('button', { name: '以队员模式报名并进入候赛' }).click();
  await page.waitForURL('**/lobby', { timeout: 20_000 });
}

export async function joinAsGuest(actor: Actor, name: string) {
  const { page } = actor;
  await expect(page.getByRole('button', { name: '报名并进入候赛' })).toBeVisible();
  await page.locator('#player-name').fill(name);
  await page.getByRole('button', { name: '报名并进入候赛' }).click();
  await page.waitForURL('**/lobby', { timeout: 20_000 });
}

export async function startRace(actor: Actor) {
  const { page } = actor;
  await page.getByRole('button', { name: '开始比赛', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: /^(确认起表|正在起表…)$/ }).click();
  await page.waitForURL('**/race', { timeout: 20_000 });
}

export async function waitResultSettled(actor: Actor, expectOutcome: 'VALID' | 'INVALID' | 'EITHER' = 'EITHER') {
  const { page } = actor;
  await expect(page.getByRole('button', { name: '查看成绩' })).toBeEnabled({ timeout: 30_000 });
  await page.getByRole('button', { name: '查看成绩' }).click();
  await page.waitForURL('**/result', { timeout: 20_000 });
  const valid = page.getByText('成绩有效', { exact: true });
  const invalid = page.getByText('成绩无效', { exact: true });
  if (expectOutcome === 'VALID') {
    await expect(valid.first()).toBeVisible({ timeout: 45_000 });
  } else if (expectOutcome === 'INVALID') {
    await expect(invalid.first()).toBeVisible({ timeout: 45_000 });
  } else {
    await expect(valid.or(invalid).first()).toBeVisible({ timeout: 45_000 });
  }
}

export async function confirmResult(actor: Actor) {
  const { page } = actor;
  const open = page.getByRole('button', { name: '确认成绩', exact: true });
  await expect(open).toBeEnabled({ timeout: 30_000 });
  await open.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await hold(dialog.page(), '确认成绩（长按 3 秒）');
  await expect(page.getByRole('dialog')).toBeHidden({ timeout: 15_000 });
  await expect(page.getByText('已确认成绩，不可撤销。').first()).toBeVisible({ timeout: 15_000 });
}

export async function appealResult(actor: Actor, reason: string) {
  const { page } = actor;
  await page.getByRole('button', { name: '提交申诉', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await page.locator('#appeal-reason').fill(reason);
  await dialog.getByRole('button', { name: /^(提交申诉|提交中…)$/ }).click();
  await expect(dialog).toBeHidden({ timeout: 15_000 });
  await expect(page.getByText(/申诉已提交|等待管理员处理申诉/).first()).toBeVisible({ timeout: 15_000 });
}

export async function returnToMemberHub(actor: Actor) {
  const { page } = actor;
  await page.getByRole('button', { name: '返回队员主页', exact: true }).click();
  await page.waitForURL('**/hub', { timeout: 20_000 });
}

export async function redeemTakeover(actor: Actor, code: string) {
  const { page } = actor;
  await page.goto(`${mobile}/settings`);
  await page.locator('#takeover-code').fill(code);
  await page.getByRole('button', { name: /^(领用参赛记录|领用中…)$/ }).click();
  const status = page.getByRole('status').filter({ hasText: '本机已接管参赛记录' });
  await expect(status).toBeVisible({ timeout: 20_000 });
  await expect(status).toContainText('旧手机的参赛凭证已失效');
  await status.getByRole('button', { name: '进入候赛' }).click();
  await page.waitForURL('**/lobby', { timeout: 20_000 });
}

export async function waitForText(page: Page, text: string | RegExp, timeout = 20_000) {
  await expect(page.getByText(text).first()).toBeVisible({ timeout });
}

export { expect };
