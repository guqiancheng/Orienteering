/**
 * G31 Web core-interaction E2E (P7).
 *
 * Covers the five GATE-V2.2-AUTO G31 interactions against one isolated
 * IMAGE-mode event seeded through the public HTTP API:
 *   1. athlete CSV import with per-row validation;
 *   2. history mixed-mode filtering (全部 / 轻量模式 / 队员模式);
 *   3. post-event training reuse switch (toggle off/on + reload persistence);
 *   4. coach analysis IMAGE pixel-registered overlay (base picture + heatmap +
 *      preview polylines);
 *   5. on-demand lazy loading of full segments and replay playback.
 */
import { expect, test } from '@playwright/test';
import { loginAdminViaUi, seedV2Scenario, type SeedResult } from './v2-pre-device-gates.fixtures';

test.describe.serial('G31 Web 核心交互', () => {
  let seed: SeedResult;

  test.beforeAll(async ({ request }) => {
    seed = await seedV2Scenario(request);
  });

  test('队员 CSV 导入：逐行校验与列表更新', async ({ page }) => {
    await loginAdminViaUi(page);
    await page.goto('/athletes');
    await expect(page.getByRole('heading', { name: '队员管理' })).toBeVisible();
    await expect(page.getByText('显示 2 / 2 名队员', { exact: true })).toBeVisible();

    const csv = [
      'member_code,name,group_name,pin',
      'G31UI1,导入甲,A组,2468',
      'G31UI2,导入乙,B组,2468',
      'G31UI3,坏口令,C组,12',
      'G31UI1,重复行,D组,2468',
    ].join('\n');
    await page.getByRole('button', { name: '批量导入队员', exact: true }).click();
    await page.locator('#athlete-csv-file').setInputFiles({
      name: 'g31-import.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(`${csv}\n`, 'utf8'),
    });
    await page.getByRole('button', { name: '开始导入' }).click();

    await expect(page.getByRole('status')).toContainText(
      'CSV 导入完成：共 4 行，创建 2 人，跳过 0 行，错误 2 行。',
    );
    await expect(page.getByRole('heading', { name: '最近一次导入结果' })).toBeVisible();
    await expect(page.locator('[data-import-status="CREATED"]')).toHaveCount(2);
    await expect(page.locator('[data-import-status="ERROR"]')).toHaveCount(2);
    await expect(page.locator('tr[data-athlete-id]').filter({ hasText: 'G31UI1' })).toContainText('导入甲');
    await expect(page.locator('tr[data-athlete-id]').filter({ hasText: 'G31UI2' })).toContainText('导入乙');
    await expect(page.locator('tr[data-athlete-id]')).toHaveCount(4);
    await expect(page.getByText('显示 4 / 4 名队员', { exact: true })).toBeVisible();
  });

  test('历史全员筛选：轻量模式与队员模式混排筛选', async ({ page }) => {
    await loginAdminViaUi(page);
    await page.goto(`/history/${seed.eventId}`);
    await expect(page.getByRole('heading', { name: '赛事摘要' })).toBeVisible();

    const leaderboardRows = page
      .locator('section', { has: page.getByRole('heading', { name: '最终排行榜' }) })
      .locator('tbody tr');
    const allRunsCard = page.locator('section[aria-labelledby="history-all-runs-title"]');
    const allRunRows = allRunsCard.locator('tbody tr');

    const allButton = page.getByRole('button', { name: '全部 (4)' });
    const lightweightButton = page.getByRole('button', { name: '轻量模式 (2)' });
    const memberButton = page.getByRole('button', { name: '队员模式 (2)' });
    await expect(allButton).toHaveAttribute('aria-pressed', 'true');
    await expect(leaderboardRows).toHaveCount(4);
    await expect(allRunRows).toHaveCount(4);
    await expect(allRunsCard).toContainText('当前显示 4 / 4 条');

    await lightweightButton.click();
    await expect(lightweightButton).toHaveAttribute('aria-pressed', 'true');
    await expect(leaderboardRows).toHaveCount(2);
    await expect(allRunRows).toHaveCount(2);
    for (let index = 0; index < 2; index += 1) {
      await expect(leaderboardRows.nth(index)).toContainText('轻量模式');
    }

    await memberButton.click();
    await expect(memberButton).toHaveAttribute('aria-pressed', 'true');
    await expect(leaderboardRows).toHaveCount(2);
    await expect(allRunRows).toHaveCount(2);
    for (let index = 0; index < 2; index += 1) {
      await expect(leaderboardRows.nth(index)).toContainText('队员模式');
    }
    await expect(leaderboardRows.filter({ hasText: '张明' })).toContainText('A组');
    await expect(leaderboardRows.filter({ hasText: '李华' })).toContainText('B组');

    await allButton.click();
    await expect(allButton).toHaveAttribute('aria-pressed', 'true');
    await expect(leaderboardRows).toHaveCount(4);
    await expect(allRunRows).toHaveCount(4);
  });

  test('开关复用：赛后复用训练开关切换并持久化', async ({ page }) => {
    await loginAdminViaUi(page);
    await page.goto(`/history/${seed.eventId}`);
    const toggle = page.locator('#allow-post-event-training');
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByText('已开启赛后复用训练', { exact: true })).toBeVisible();

    await toggle.click();
    await expect(page.getByRole('status')).toContainText('已关闭赛后复用训练。');
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByText('已关闭赛后复用训练', { exact: true })).toBeVisible();

    await toggle.click();
    await expect(page.getByRole('status')).toContainText('已开启赛后复用训练。');
    await expect(toggle).toHaveAttribute('aria-checked', 'true');

    await page.reload();
    await expect(page.locator('#allow-post-event-training')).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByText('已开启赛后复用训练', { exact: true })).toBeVisible();
  });

  test('教练分析台：IMAGE 叠图与分段懒加载回放', async ({ page }) => {
    const segmentRequests: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/api/v1/admin/tracks/') && request.url().endsWith('/segments')) {
        segmentRequests.push(request.url());
      }
    });

    await loginAdminViaUi(page);
    await page.goto(`/events/${seed.eventId}/analysis`);
    await expect(page.getByRole('heading', { name: '教练分析台' })).toBeVisible();

    const map = page.getByTestId('coach-analysis-map');
    await expect(map).toHaveAttribute('data-map-mode', 'IMAGE');
    await expect(map.locator('svg image')).toHaveAttribute('href', /^blob:/);
    await expect(map.locator('[data-heatmap-cell]').first()).toBeVisible();
    await expect(map.locator('[data-preview-key]')).toHaveCount(2);
    await expect(page.getByRole('heading', { name: 'IMAGE 配准精度' })).toBeVisible();
    await expect(page.getByText('240', { exact: true })).toBeVisible();

    const previewButtons = page.locator('[data-testid^="analysis-preview-RACE-"]');
    await expect(previewButtons).toHaveCount(2);

    // Full segments are not fetched until the on-demand button is clicked.
    expect(segmentRequests).toHaveLength(0);
    await expect(page.getByTestId('ghost-replay-loaded')).toHaveCount(0);
    await page.getByTestId('ghost-load-segments').click();
    await expect(page.getByTestId('ghost-replay-loaded')).toBeVisible();
    expect(segmentRequests).toHaveLength(1);
    expect(segmentRequests[0]).toContain('/api/v1/admin/tracks/RACE/');
    await expect(page.getByTestId('ghost-preview-list')).toContainText('1 段 / 120 点');
    const lines = page.getByTestId('ghost-replay-loaded').locator('svg polyline');
    await expect(lines).toHaveCount(1);
    expect(await lines.evaluate((line: SVGPolylineElement) => line.points.numberOfItems)).toBe(120);

    const clock = page.getByTestId('ghost-replay-clock');
    const initialClock = (await clock.textContent()) ?? '';
    await page.getByTestId('ghost-play-toggle').click();
    await expect(page.getByTestId('ghost-play-toggle')).toContainText('暂停回放');
    await expect(clock).not.toHaveText(initialClock);
    await expect(page.locator('[data-testid^="ghost-marker-"]')).toHaveCount(1);
    await page.getByTestId('ghost-play-reset').click();
    await expect(page.getByTestId('ghost-play-toggle')).toContainText('播放回放');

    // Switching preview resets the panel; the second track needs its own load.
    await previewButtons.nth(1).click();
    await previewButtons.nth(0).click();
    await expect(previewButtons.nth(1)).toHaveAttribute('aria-pressed', 'true');
    await expect(previewButtons.nth(0)).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByTestId('ghost-replay-loaded')).toHaveCount(0);
    await page.getByTestId('ghost-load-segments').click();
    await expect(page.getByTestId('ghost-replay-loaded')).toBeVisible();
    expect(segmentRequests).toHaveLength(2);
    expect(segmentRequests[1]).not.toBe(segmentRequests[0]);
  });
});
