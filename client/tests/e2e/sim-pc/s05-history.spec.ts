import { test, expect, verify, done, artifact } from './observations';
import { writeFileSync } from 'node:fs';
import { loginAdminViaUi } from '../v2-pre-device-gates.fixtures';
import { history, library } from './scenario-data';
import { download } from './downloads';

test('S05 下载和安全清理', async ({page, request}) => {
  const seed = await history(request, true);
  await library(request, seed.adminToken);
  await history(request);
  await loginAdminViaUi(page);
  await page.goto('/history/' + seed.eventId);
  await download(page, '导出 CSV', 'results.csv');
  await download(page, '生成战报长图', 'plain.png');
  await page.goto('/events/' + seed.eventId);
  await page.getByTestId('poster-include-heatmap').check();
  await download(page, '生成战报长图', 'heat.png');
  verify('downloads');
  const before = JSON.parse(verify('before', String(seed.eventId)));
  await page.goto('/history/' + seed.eventId);
  await page.getByRole('button', {name: '清理本场全部原片'}).click();
  await page.getByRole('button', {name: '确认清理', exact: true}).click();
  await expect(page.getByRole('status')).toContainText(/已清理本场原片 8 张，清除逐点定位坐标 8 条/);
  await page.reload();
  await expect(page.getByRole('button', {name: '本场原片已清理'})).toBeDisabled();
  const after = JSON.parse(verify('after', String(seed.eventId)));
  writeFileSync(artifact('resources.json'), JSON.stringify({before, after}));
  const removed = Object.keys(before.files).filter(k => !after.files[k]);
  expect(removed).toHaveLength(8);
  for (const key of removed) {
    expect(key.startsWith('media/events/' + seed.eventId + '/runs/')).toBeTruthy();
    delete before.files[key];
  }
  expect(after).toEqual(before);
  await page.goto('/events/' + seed.eventId + '/analysis');
  await expect(page.locator('[data-heatmap-cell]').first()).toBeVisible();
  done('S05', ['W05','W06','W07','W08','W09','W10','W11','W12']);
});
