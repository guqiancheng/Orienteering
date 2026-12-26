import { test, expect, done } from './observations';
import { artifact, dir, verify } from './observations';
import { actorLauncher, setSensor, hold, type Actor } from './browser-device';
import * as ui from './actors';
import { auth } from './scenario-data';
import { API, ROUTE, buildTrackBody, seedV2Scenario } from '../v2-pre-device-gates.fixtures';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { APIRequestContext, Page } from '@playwright/test';

function stableSortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stableSortJson(item));
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.keys(record).sort().reduce<Record<string, unknown>>((acc, key) => {
      acc[key] = stableSortJson(record[key]);
      return acc;
    }, {});
  }
  return value;
}

function hashTree(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  const walk = (current: string) => {
    for (const entry of readdirSync(current)) {
      const full = join(current, entry);
      if (statSync(full).isDirectory()) walk(full);
      else out[full.slice(path.length).replace(/\\/g, '/')] = createHash('sha256').update(readFileSync(full)).digest('hex');
    }
  };
  walk(path);
  return out;
}

async function eventFacts(request: APIRequestContext, seed: { eventId: number; adminToken: string }) {
  const detail = await (await request.get(`${API}/admin/events/${seed.eventId}`, {
    headers: auth(seed.adminToken),
  })).json();
  const history = await (await request.get(`${API}/admin/events/${seed.eventId}/history`, {
    headers: auth(seed.adminToken),
  })).json();
  return {
    state_version: detail.state_version,
    max_runners: detail.max_runners,
    runs: `${history.registered_count}/${history.finished_count}/${history.valid_count}`,
    leaderboard: JSON.stringify(history.leaderboard),
    capacity: `${history.occupied_count}/${history.registration_cancelled_count}`,
    media: hashTree(join(dir, 'data', 'media')),
  };
}

async function trainingRunIdFromStorage(page: Page): Promise<number> {
  const raw = await page.evaluate(() => localStorage.getItem('CapacitorStorage.orienteering.training.state.v1'));
  expect(raw, 'training state persisted').toBeTruthy();
  const parsed = JSON.parse(raw!) as { trainingRunId?: number; state?: { trainingRunId?: number } };
  const id = parsed.trainingRunId ?? parsed.state?.trainingRunId;
  expect(id).toBeGreaterThan(0);
  return id!;
}

function startTrainingButton(page: Page, eventName: string) {
  return page.getByRole('region', { name: '训练课程列表' })
    .locator('section', { has: page.getByRole('heading', { name: eventName, exact: true }) })
    .getByRole('button', { name: '开始训练', exact: true });
}

test('s06 纸质图训练与教练分析台', async ({ request }) => {
  const actors: Actor[] = [];
  try {
    await runTrainingScenario(request, actorLauncher(actors));
  } finally {
    for (const actor of actors) await actor.close();
  }
});

async function runTrainingScenario(request: APIRequestContext, launch: ReturnType<typeof actorLauncher>) {
  const seed = await seedV2Scenario(request);
  const eventId = seed.eventId;
  const beforeFacts = await eventFacts(request, seed);
  writeFileSync(artifact('s06-before.json'), JSON.stringify(beforeFacts));

  // Extra training track made of two segments with a boot gap for replay analytics.
  const member = seed.members[0];
  const gapKeys = ['s06-gap-training:boot-g1:0', 's06-gap-training:boot-g2:0'];
  const prepared = await request.post(`${API}/athlete/training-runs/prepare`, {
    headers: auth(member.token),
    data: { event_id: eventId, client_training_id: 's06-gap-training' },
  });
  expect(prepared.ok(), await prepared.text()).toBeTruthy();
  const prep = await prepared.json();
  const gapRunId = prep.training_run_id as number;
  const gapUploadToken = prep.training_upload_token as string;
  const baseNow = Date.now() - 180_000;
  const finishBody: Record<string, unknown> = {
    started_at_device: baseNow, started_boot_id: 'boot-g1', started_elapsed_ms: 1_000,
    finished_at_device: baseNow + 120_000, finished_boot_id: 'boot-g1', finished_elapsed_ms: 121_000,
    expected_segment_keys: gapKeys,
    punches: ROUTE.controls.map((control, index) => ({
      seq: index + 1, attempt_seq: index + 1,
      captured_at_device: baseNow + (index + 1) * 30_000, captured_boot_id: 'boot-g1',
      captured_elapsed_ms: 1_000 + (index + 1) * 30_000,
      lng_wgs84: control.lng, lat_wgs84: control.lat, accuracy_m: 5.0, is_mock_location: false,
    })),
  };
  finishBody.payload_sha256 = createHash('sha256')
    .update(JSON.stringify(stableSortJson(finishBody)), 'utf8').digest('hex');
  const gapFinish = await request.post(`${API}/athlete/training-runs/${gapRunId}/finish`, {
    headers: auth(gapUploadToken), data: finishBody,
  });
  expect(gapFinish.ok(), await gapFinish.text()).toBeTruthy();
  for (const [index, key] of gapKeys.entries()) {
    const upload = await request.put(`${API}/athlete/training-runs/${gapRunId}/track`, {
      headers: auth(gapUploadToken),
      data: {
        ...buildTrackBody(key, baseNow, 30 + index),
        segment_key: key, start_boot_id: `boot-g${index + 1}`, start_elapsed_ms: 1_000,
        expected_segment_keys: gapKeys,
      },
    });
    expect(upload.ok(), await upload.text()).toBeTruthy();
  }

  // --- A (member 张明): paper-map training with virtual sensor replay --------------
  const A = await launch('A', { sensor: true });
  let fileChoosers = 0;
  A.page.on('filechooser', () => { fileChoosers += 1; });
  await ui.loginAthlete(A, member.member_code, '2468');
  await A.page.goto('http://127.0.0.1:15662/training/courses');
  await expect(A.page.getByRole('heading', { name: '赛后复用训练' })).toBeVisible({ timeout: 20_000 });
  await expect(A.page.getByText(seed.eventName).first()).toBeVisible();
  // Accuracy above 50 m from the start guarantees the first punch fails on precision.
  await setSensor(A.page, { lat: ROUTE.controls[0].lat, lng: ROUTE.controls[0].lng, accuracy: 65, provider: 'gps' });
  const requestMark = A.requests.length;
  await startTrainingButton(A.page, seed.eventName).click();
  await A.page.waitForURL('**/training/run', { timeout: 20_000 });
  await expect(A.page.getByRole('heading', { name: '纯纸质图训练' })).toBeVisible();
  await expect(A.page.getByRole('heading', { name: '第 1 点' })).toBeVisible({ timeout: 20_000 });
  await A.page.waitForTimeout(1_200);
  await A.page.getByRole('button', { name: 'GPS 打卡', exact: true }).click();
  await expect(A.page.getByText(/定位精度 65 m 超过 50 m/)).toBeVisible();
  await expect(A.page.getByRole('heading', { name: '第 2 点' })).toBeVisible();
  // Accuracy recovers: return to point 1 and re-punch (补打) until it passes.
  await setSensor(A.page, { accuracy: 8 });
  await A.page.waitForTimeout(1_100);
  await A.page.getByRole('button', { name: '上一个打卡点' }).click();
  await expect(A.page.getByRole('heading', { name: '第 1 点' })).toBeVisible();
  await expect(A.page.getByText('已打卡 1 次')).toBeVisible();
  await expect(A.page.getByRole('button', { name: 'GPS 补打本点' })).toBeVisible();
  await A.page.getByRole('button', { name: 'GPS 补打本点' }).click();
  await expect(A.page.getByText('已打卡 2 次')).toBeVisible();
  await A.page.getByRole('button', { name: '下一个打卡点' }).click();
  await expect(A.page.getByRole('heading', { name: '第 2 点' })).toBeVisible();
  await setSensor(A.page, { lat: ROUTE.controls[1].lat, lng: ROUTE.controls[1].lng, accuracy: 8 });
  await A.page.waitForTimeout(1_100);
  await A.page.getByRole('button', { name: 'GPS 打卡', exact: true }).click();
  await expect(A.page.getByText('已打 2 / 2 个点位')).toBeVisible();

  // Stop locally while the API is unreachable, then let reconnect upload automatically.
  const dropApi = (route: { abort: (reason: string) => Promise<void> }) => route.abort('failed');
  await A.context.route('**/api/v1/**', dropApi);
  await hold(A.page, '完成训练并停表（长按 3 秒）');
  await A.page.waitForURL('**/training/upload', { timeout: 20_000 });
  await expect(A.page.getByRole('heading', { name: '提交进度' })).toBeVisible();
  await A.context.unroute('**/api/v1/**', dropApi);
  await A.page.waitForURL('**/training/result', { timeout: 45_000 });
  await expect(A.page.getByText('训练有效').first()).toBeVisible({ timeout: 20_000 });
  await expect(A.page.getByText('逐点判定')).toBeVisible();
  const trainingRunId = await trainingRunIdFromStorage(A.page);
  const trainingRequests = A.requests.slice(requestMark);
  expect(trainingRequests.filter((url) =>
    /artifacts|base-image|map-library|join-qr|map_player|map_staff|cards\.pdf|\/attempts\/|\/runs\/|ocr|survey/.test(url)))
    .toEqual([]);
  expect(fileChoosers).toBe(0);

  // Hub history now lists both the formal race and the training record.
  await A.page.getByRole('button', { name: '返回队员主页并清理本机' }).click();
  await A.page.getByRole('dialog').getByRole('button', { name: '确认退出并清理' }).click();
  await A.page.waitForURL('**/hub', { timeout: 20_000 });
  await expect(A.page.getByText('3 条', { exact: true })).toBeVisible({ timeout: 20_000 });
  const hubText = await A.page.locator('main').innerText();
  expect(hubText).toContain('正式赛');
  expect(hubText.match(/训练/g)?.length).toBeGreaterThanOrEqual(2);
  expect(hubText).toContain(seed.eventName);
  expect(hubText).toContain('训练有效');

  // --- M (member 李华): explicit mock configuration must be rejected ----------------
  const M = await launch('M');
  await ui.loginAthlete(M, seed.members[1].member_code, '2468');
  await expect(M.page.getByText('李华').first()).toBeVisible();
  await M.page.goto('http://127.0.0.1:15662/training/courses');
  await expect(M.page.getByRole('heading', { name: '赛后复用训练' })).toBeVisible({ timeout: 20_000 });
  await M.page.evaluate(({ lat, lng }) => {
    localStorage.setItem('CapacitorStorage.orienteering.mock_gps', JSON.stringify({
      enabled: true, lat, lng, accuracy: 5,
    }));
  }, { lat: ROUTE.controls[0].lat, lng: ROUTE.controls[0].lng });
  await startTrainingButton(M.page, seed.eventName).click();
  await M.page.waitForURL('**/training/run', { timeout: 20_000 });
  await expect(M.page.getByRole('heading', { name: '第 1 点' })).toBeVisible({ timeout: 20_000 });
  await M.page.waitForTimeout(800);
  await M.page.getByRole('button', { name: 'GPS 打卡', exact: true }).click();
  await expect(M.page.getByRole('heading', { name: '第 2 点' })).toBeVisible();
  await expect(M.page.getByText(/模拟定位|未获取到有效定位/).first()).toBeVisible();
  await M.page.getByRole('button', { name: 'GPS 打卡', exact: true }).click();
  await expect(M.page.getByText('已打 2 / 2 个点位')).toBeVisible();
  await hold(M.page, '完成训练并停表（长按 3 秒）');
  await M.page.waitForURL(/\/training\/(upload|result)$/, { timeout: 20_000 });
  await M.page.waitForURL('**/training/result', { timeout: 45_000 });
  await expect(M.page.getByText('训练无效').first()).toBeVisible({ timeout: 20_000 });
  const mockRunId = await trainingRunIdFromStorage(M.page);

  const afterFacts = await eventFacts(request, seed);
  writeFileSync(artifact('s06-after.json'), JSON.stringify(afterFacts));

  // --- W (coach web): reuse switch, then analysis scopes and lazy replay ----------
  const W = await launch('W');
  await ui.loginWebAdmin(W);
  await W.page.goto(`http://127.0.0.1:15661/history/${eventId}`);
  const toggle = W.page.locator('#allow-post-event-training');
  await expect(toggle).toHaveAttribute('aria-checked', 'true', { timeout: 20_000 });
  await toggle.click();
  await expect(W.page.getByRole('status')).toContainText('已关闭赛后复用训练。');
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await toggle.click();
  await expect(W.page.getByRole('status')).toContainText('已开启赛后复用训练。');
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await W.page.reload();
  await expect(W.page.locator('#allow-post-event-training')).toHaveAttribute('aria-checked', 'true');
  await expect(W.page.getByText('已开启赛后复用训练', { exact: true })).toBeVisible();

  const segmentRequests: string[] = [];
  W.page.on('request', (request) => {
    if (request.url().includes('/api/v1/admin/tracks/') && request.url().endsWith('/segments')) {
      segmentRequests.push(request.url());
    }
  });
  await W.page.goto(`http://127.0.0.1:15661/events/${eventId}/analysis`);
  await expect(W.page.getByRole('heading', { name: '教练分析台' })).toBeVisible({ timeout: 20_000 });
  const map = W.page.getByTestId('coach-analysis-map');
  await expect(map).toHaveAttribute('data-map-mode', 'IMAGE');
  await expect(map.locator('svg image')).toHaveAttribute('href', /^blob:/);
  await expect(map.locator('[data-heatmap-cell]').first()).toBeVisible();
  await expect(map.locator('svg circle').first()).toBeVisible();
  expect(await map.locator('svg circle').count()).toBeGreaterThanOrEqual(4);
  await expect(W.page.getByRole('heading', { name: 'IMAGE 配准精度' })).toBeVisible();
  await expect(W.page.locator('[data-testid^="analysis-preview-RACE-"]')).toHaveCount(2);
  await expect(W.page.locator('[data-testid^="analysis-preview-TRAINING-"]')).toHaveCount(0);

  // Switch to training scope: heatmap, known control projection and lazy segments.
  await W.page.getByTestId('analysis-scope-TRAINING').click();
  await expect(W.page.locator('[data-testid^="analysis-preview-TRAINING-"]')).toHaveCount(1, { timeout: 20_000 });
  await expect(W.page.locator('[data-testid^="analysis-preview-RACE-"]')).toHaveCount(0);
  await expect(W.page.getByTestId('ghost-replay-loaded')).toHaveCount(0);
  await expect(map.locator('[data-heatmap-cell]').first()).toBeVisible();
  expect(segmentRequests).toHaveLength(0);
  await W.page.getByTestId('ghost-load-segments').click();
  await expect(W.page.getByTestId('ghost-replay-loaded')).toBeVisible();
  expect(segmentRequests).toHaveLength(1);
  expect(segmentRequests[0]).toContain('/api/v1/admin/tracks/TRAINING/');
  await expect(W.page.getByTestId('ghost-preview-list')).toContainText(`轨迹 #${gapRunId} · 2 段 / 240 点`);
  // Ghost Replay renders separate polylines at gaps. Each seeded boot spans 180 s.
  const lines = W.page.getByTestId('ghost-replay-loaded').locator('svg polyline');
  await expect(lines).toHaveCount(2);
  expect(await lines.evaluateAll((paths: SVGPolylineElement[]) =>
    paths.map((line) => line.points.numberOfItems))).toEqual([120, 120]);

  const clock = W.page.getByTestId('ghost-replay-clock');
  const initialClock = (await clock.textContent()) ?? '';
  await W.page.getByTestId('ghost-play-toggle').click();
  await expect(W.page.getByTestId('ghost-play-toggle')).toContainText('暂停回放');
  await expect(clock).not.toHaveText(initialClock);
  const marker = W.page.locator('[data-testid^="ghost-marker-"]');
  await expect(marker).toHaveCount(1);
  await W.page.getByTestId('ghost-play-toggle').click();
  await expect(W.page.getByTestId('ghost-play-toggle')).toContainText('播放回放');
  const progress = W.page.getByTestId('ghost-replay-progress');
  await progress.fill('180500');
  await expect(marker).toHaveAttribute('data-in-gap', 'true');
  await progress.fill('181000');
  await expect(marker).toHaveAttribute('data-in-gap', 'false');
  await W.page.getByTestId('ghost-play-reset').click();
  await expect(W.page.getByTestId('ghost-play-toggle')).toContainText('播放回放');

  await expect(clock).toHaveText(initialClock);

  // Compare scope merges both owners; switching clears the loaded replay again.
  await W.page.getByTestId('analysis-scope-COMPARE').click();
  await expect(W.page.locator('[data-testid^="analysis-preview-"]')).toHaveCount(3, { timeout: 20_000 });
  await expect(W.page.getByTestId('ghost-replay-loaded')).toHaveCount(0);
  await W.page.getByTestId('ghost-load-segments').click();
  await expect(W.page.getByTestId('ghost-replay-loaded')).toBeVisible();
  expect(segmentRequests).toHaveLength(2);
  await W.page.getByTestId('analysis-scope-RACE').click();
  await expect(W.page.locator('[data-testid^="analysis-preview-RACE-"]')).toHaveCount(2, { timeout: 20_000 });
  await expect(W.page.getByTestId('ghost-replay-loaded')).toHaveCount(0);

  verify('s06', String(eventId), String(trainingRunId), String(mockRunId), 's06-before.json', 's06-after.json');
  done('S06', ['F13', 'F14', 'F16', 'F17', 'F18', 'F19', 'F20'], {
    event: eventId, training_run: trainingRunId, mock_run: mockRunId, gap_training: gapRunId,
    scopes: ['RACE', 'TRAINING', 'COMPARE'], no_camera_or_ocr: true,
  });
}
