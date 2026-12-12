import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
const browser = await chromium.launch({ channel: process.env.REVIEW_BROWSER_CHANNEL ?? 'msedge' });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.addInitScript(() =>
    localStorage.setItem(
      'CapacitorStorage.orienteering.event_admin.session.v1',
      JSON.stringify({ eventId: 1, adminToken: 'isolated', expiresAt: Date.now() + 3600000 }),
    ),
  );
  const player = (id, name) => ({
    run_id: id,
    player_name: name,
    bib: String(id),
    phase: 'SUBMITTED',
    outcome: 'VALID',
    clock_anomaly: true,
    clock_review_state: 'PENDING',
    started_at_device: 0,
    finished_at_device: 3600000,
    started_boot_id: 'boot-start',
    finished_boot_id: 'boot-end',
    duration_ms: 3600000,
    server_started_at: 0,
    finish_received_at: 3600000,
  });
  let reviews = [player(1, '选手甲'), player(2, '选手乙'), player(3, '选手丙')];
  const submitted = [];
  await page.route('**/api/v1/events/1/clock-reviews', async (route) => {
    await route.fulfill({ json: { event_id: 1, items: reviews } });
  });
  await page.route('**/api/v1/runs/*/clock-review', async (route) => {
    const runId = Number(route.request().url().match(/runs\/(\d+)\/clock-review/)[1]);
    const body = route.request().postDataJSON();
    submitted.push({ runId, decision: body.decision });
    reviews = reviews.filter((item) => item.run_id !== runId);
    await route.fulfill({
      json: {
        run_id: runId,
        phase: 'SUBMITTED',
        outcome: 'VALID',
        appeal_state: 'NONE',
        clock_review_state: body.decision,
      },
    });
  });
  await page.goto(process.env.REVIEW_URL ?? 'http://127.0.0.1:15462/admin/events/1/clock-reviews');
  const dialog = page.getByRole('dialog');
  const wait = async (f) => {
    for (let i = 0; i < 200; i++) {
      if (await f()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw Error('状态等待超时');
  };
  const processedCount = () => page.getByText('已处理', { exact: true }).count();
  // 行序按 DOM 顺序取，排除顶部状态提示里的姓名干扰。
  const rowOrder = () => page.getByText(/^选手[甲乙丙] · [123]$/).allInnerTexts();

  await page.getByText('选手甲 · 1').first().waitFor();
  assert.equal(await processedCount(), 0);

  // 处理选手甲（批准）：摘要留在原位，选手乙、丙不因列表缩短而上移。
  await page.getByRole('button', { name: '批准核时' }).first().click();
  await dialog.waitFor();
  assert.match(await dialog.innerText(), /本次处理的参赛者[\s\S]*选手甲[\s\S]*参赛号 1/);
  await dialog.locator('#clock-approve-duration').fill('125.3');
  await dialog.getByRole('button', { name: '确认核准' }).click();
  await wait(async () => (await processedCount()) === 1);
  const ordered = ['选手甲 · 1', '选手乙 · 2', '选手丙 · 3'];
  assert.deepEqual(await rowOrder(), ordered);

  // 列表变短后仍绑定所点记录：驳回选手乙，对话框必须显示乙。
  await page.getByRole('button', { name: '驳回并判无效' }).first().click();
  await dialog.waitFor();
  assert.match(await dialog.innerText(), /本次处理的参赛者[\s\S]*选手乙[\s\S]*参赛号 2/);
  await dialog.locator('#clock-reject-note').fill('G402 回归：设备重启无法确认有效用时。');
  await dialog.getByRole('button', { name: '确认驳回' }).click();
  await wait(async () => (await processedCount()) === 2);
  assert.deepEqual(await rowOrder(), ordered);

  // 处理最后一条；全部处理后不再出现待处理列表。
  await page.getByRole('button', { name: '批准核时' }).first().click();
  await dialog.waitFor();
  assert.match(await dialog.innerText(), /本次处理的参赛者[\s\S]*选手丙[\s\S]*参赛号 3/);
  await dialog.locator('#clock-approve-duration').fill('2:05.3');
  await dialog.getByRole('button', { name: '确认核准' }).click();
  await wait(async () => (await processedCount()) === 3);
  await page.getByText('暂无待核时记录').waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.deepEqual(submitted, [
    { runId: 1, decision: 'APPROVED' },
    { runId: 2, decision: 'REJECTED' },
    { runId: 3, decision: 'APPROVED' },
  ]);
  await page.screenshot({
    path:
      process.env.REVIEW_SNAPSHOT ??
      'C:/Users/Administrator/AppData/Local/Temp/m4-gate4-ux-clock-review.png',
    fullPage: true,
  });
  console.log('PASS: 摘要留原位、未处理记录不上移、对话框绑定所点记录、无误提交');
} finally {
  await browser.close();
}
