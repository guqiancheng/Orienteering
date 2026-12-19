import { test, expect, done } from './observations';
import { artifact, fixture, verify } from './observations';
import { actorLauncher, finishRace, punchControl, type Actor } from './browser-device';
import * as ui from './actors';
import { seedOpenEvent, auth } from './scenario-data';
import { API, ROUTE, buildTrackBody } from '../v2-pre-device-gates.fixtures';
import { readFileSync, writeFileSync } from 'node:fs';
import type { APIRequestContext } from '@playwright/test';

interface GuestRun {
  runId: number;
  token: string;
  bib: string;
}

async function joinGuest(request: APIRequestContext, eventId: number, name: string, device: string): Promise<GuestRun> {
  const response = await request.post(`${API}/events/${eventId}/runs`, {
    data: { player_name: name, device_id: device, join_request_id: `${device}-join-${Date.now()}` },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  const body = await response.json();
  return { runId: body.run_id as number, token: body.run_token as string, bib: body.bib as string };
}

async function apiOk(response: { ok: () => boolean; status: () => number; text: () => Promise<string> }, label: string) {
  if (!response.ok()) throw new Error(`${label} failed (${response.status()}): ${await response.text()}`);
}

async function waitSettled(request: APIRequestContext, run: GuestRun): Promise<any> {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    const response = await request.get(`${API}/runs/${run.runId}/result`, { headers: auth(run.token) });
    await apiOk(response, `result ${run.runId}`);
    const body = await response.json();
    if (body.result_ready_at != null) return body;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`run ${run.runId} did not settle`);
}

test('s04 核验申诉核时关赛与独立统计', async ({ request }) => {
  const actors: Actor[] = [];
  try {
    await runReviewScenario(request, actorLauncher(actors));
  } finally {
    for (const actor of actors) await actor.close();
  }
});

async function runReviewScenario(request: APIRequestContext, launch: ReturnType<typeof actorLauncher>) {
  fixture('photo');
  const seed = await seedOpenEvent(request, '', 'S04 核验申诉赛');
  const eventId = seed.eventId;
  const base = Date.now() - 300_000;

  // --- A (member 陈晨, real UI): blurred first shot then retake (补拍采纳) --------
  const A = await launch('A');
  await ui.loginAthlete(A, 'S01001', '2468');
  await ui.joinByCode(A, seed.joinCode);
  await ui.joinAsMember(A, '陈晨', 'S01001');
  await ui.startRace(A);
  await punchControl(A, artifact('blur.jpg'));
  await expect(A.page.getByText('已拍 1/2')).toBeVisible();
  await punchControl(A, artifact('T4.jpg'));
  await expect(A.page.getByText('已拍 2/2')).toBeVisible();
  await A.page.getByRole('button', { name: '上一个打卡点' }).click();
  await expect(A.page.getByRole('button', { name: '重拍本点', exact: true })).toBeVisible();
  await punchControl(A, artifact('A7.jpg'));
  await finishRace(A);
  await ui.waitResultSettled(A, 'VALID');
  await ui.confirmResult(A);

  // --- B (member 林晓, real UI): blurred original -> invalid -> submits appeal -----
  const B = await launch('B');
  await ui.loginAthlete(B, 'S01002', '2468');
  await ui.joinByCode(B, seed.joinCode);
  await ui.joinAsMember(B, '林晓', 'S01002');
  const bSessionRaw = await B.page.evaluate(() => localStorage.getItem('CapacitorStorage.orienteering.player.session.v1'));
  const bSession = JSON.parse(bSessionRaw!) as { runId: number; runToken: string };
  await ui.startRace(B);
  await punchControl(B, artifact('blur.jpg'));
  await expect(B.page.getByText('已拍 1/2')).toBeVisible();
  await punchControl(B, artifact('T4.jpg'));
  await expect(B.page.getByText('已拍 2/2')).toBeVisible();
  await finishRace(B);
  await ui.waitResultSettled(B, 'INVALID');
  await ui.appealResult(B, '点位 1 原始照片失焦，申请管理员结合定位与补拍事实复核。');
  await expect(B.page.getByText(/等待管理员处理/).first()).toBeVisible();

  // B's member track holds two segments with a boot gap for the reference card.
  const segB1 = 'devB-row:boot-b1:0';
  const segB2 = 'devB-row:boot-b2:0';
  for (const [key, boot, seedNumber] of [[segB1, 'boot-b1', 3], [segB2, 'boot-b2', 4]] as const) {
    const upload = await request.put(`${API}/runs/${bSession.runId}/track`, {
      headers: auth(bSession.runToken),
      data: {
        ...buildTrackBody(key, base, seedNumber),
        segment_key: key, start_boot_id: boot, start_elapsed_ms: 1_000,
        expected_segment_keys: [segB1, segB2],
      },
    });
    await apiOk(upload, `track ${key}`);
  }

  // --- C (guest 周杰): cross-boot timing triggers clock review --------------------
  const clockRun = await joinGuest(request, eventId, '周杰', 's04-clock');
  await apiOk(await request.post(`${API}/runs/${clockRun.runId}/start`, {
    headers: auth(clockRun.token),
    data: { started_at_device: base, started_boot_id: 'boot-old', started_elapsed_ms: 1_000 },
  }), 'clock start');
  await apiOk(await request.post(`${API}/runs/${clockRun.runId}/finish-intent`, {
    headers: auth(clockRun.token),
    data: {
      type: 'FINISHED', started_at_device: base, started_boot_id: 'boot-old', started_elapsed_ms: 1_000,
      finished_at_device: base + 180_000, finished_boot_id: 'boot-new', finished_elapsed_ms: 185_000,
      expected_attempt_ids: ['s04-c1', 's04-c2'], expected_segment_keys: ['s04-clock:boot-new:1'],
    },
  }), 'clock finish');
  for (const [seq, id, photo, elapsed] of [
    [1, 's04-c1', 'A7.jpg', 61_000], [2, 's04-c2', 'T4.jpg', 125_000],
  ] as const) {
    const control = ROUTE.controls[seq - 1];
    await apiOk(await request.put(`${API}/runs/${clockRun.runId}/attempts/${id}`, {
      headers: auth(clockRun.token),
      multipart: {
        seq: String(seq), attempt_seq: String(seq), captured_at_device: String(base + elapsed),
        captured_boot_id: seq === 1 ? 'boot-old' : 'boot-new', captured_elapsed_ms: String(elapsed),
        lng: String(control.lng), lat: String(control.lat), accuracy: '5.0', gps_fix_age_ms: '100',
        gps_provider: 'gps',
        photo: { name: 'attempt.jpg', mimeType: 'image/jpeg', buffer: readFileSync(artifact(photo)) },
      },
    }), `clock attempt ${seq}`);
  }
  const clockResult = await waitSettled(request, clockRun);
  expect(clockResult.outcome).toBe('VALID');
  expect(clockResult.clock_review_state).toBe('PENDING');

  // --- D (guest 吴瑶): natural GPS drift -> verification falls back to OCR --------
  const driftRun = await joinGuest(request, eventId, '吴瑶', 's04-drift');
  await apiOk(await request.post(`${API}/runs/${driftRun.runId}/start`, {
    headers: auth(driftRun.token),
    data: { started_at_device: base + 500, started_boot_id: 'boot-drift', started_elapsed_ms: 1_000 },
  }), 'drift start');
  await apiOk(await request.post(`${API}/runs/${driftRun.runId}/finish-intent`, {
    headers: auth(driftRun.token),
    data: {
      type: 'FINISHED', started_at_device: base + 500, started_boot_id: 'boot-drift', started_elapsed_ms: 1_000,
      finished_at_device: base + 120_500, finished_boot_id: 'boot-drift', finished_elapsed_ms: 121_000,
      expected_attempt_ids: ['s04-d1', 's04-d2'], expected_segment_keys: ['s04-drift:boot-drift:0'],
    },
  }), 'drift finish');
  for (const [seq, id, photo, elapsed] of [
    [1, 's04-d1', 'A7.jpg', 31_000], [2, 's04-d2', 'T4.jpg', 91_000],
  ] as const) {
    const control = ROUTE.controls[seq - 1];
    await apiOk(await request.put(`${API}/runs/${driftRun.runId}/attempts/${id}`, {
      headers: auth(driftRun.token),
      multipart: {
        seq: String(seq), attempt_seq: String(seq), captured_at_device: String(base + 500 + elapsed),
        captured_boot_id: 'boot-drift', captured_elapsed_ms: String(1_000 + elapsed),
        lng: String(control.lng + 0.0012), lat: String(control.lat), accuracy: '5.0',
        gps_fix_age_ms: '100', gps_provider: 'gps',
        photo: { name: 'attempt.jpg', mimeType: 'image/jpeg', buffer: readFileSync(artifact(photo)) },
      },
    }), `drift attempt ${seq}`);
  }
  const driftResult = await waitSettled(request, driftRun);
  expect(driftResult.outcome).toBe('VALID');
  for (const control of driftResult.controls) {
    expect(control.adopted_attempt.gps_pass).toBe(false);
    expect(control.adopted_attempt.ocr_pass).toBe(true);
  }
  await apiOk(await request.post(`${API}/runs/${driftRun.runId}/confirm`, {
    headers: auth(driftRun.token),
  }), 'drift confirm');

  // --- E (guest 孙浩): skipped control one -> missing evidence (缺件) -------------
  const missingRun = await joinGuest(request, eventId, '孙浩', 's04-missing');
  await apiOk(await request.post(`${API}/runs/${missingRun.runId}/start`, {
    headers: auth(missingRun.token),
    data: { started_at_device: base + 1_500, started_boot_id: 'boot-miss', started_elapsed_ms: 1_000 },
  }), 'missing start');
  await apiOk(await request.post(`${API}/runs/${missingRun.runId}/finish-intent`, {
    headers: auth(missingRun.token),
    data: {
      type: 'FINISHED', started_at_device: base + 1_500, started_boot_id: 'boot-miss', started_elapsed_ms: 1_000,
      finished_at_device: base + 91_500, finished_boot_id: 'boot-miss', finished_elapsed_ms: 91_000,
      expected_attempt_ids: ['s04-e1', 's04-e2'], expected_segment_keys: ['s04-missing:boot-miss:0'],
    },
  }), 'missing finish');
  for (const [id, attemptSeq, elapsed] of [['s04-e1', 1, 46_000], ['s04-e2', 2, 66_000]] as const) {
    await apiOk(await request.put(`${API}/runs/${missingRun.runId}/attempts/${id}`, {
      headers: auth(missingRun.token),
      multipart: {
        seq: '2', attempt_seq: String(attemptSeq), captured_at_device: String(base + 1_500 + elapsed),
        captured_boot_id: 'boot-miss', captured_elapsed_ms: String(1_000 + elapsed),
        lng: String(ROUTE.controls[1].lng), lat: String(ROUTE.controls[1].lat), accuracy: '5.0',
        gps_fix_age_ms: '100', gps_provider: 'gps',
        photo: { name: 'attempt.jpg', mimeType: 'image/jpeg', buffer: readFileSync(artifact('T4.jpg')) },
      },
    }), `missing attempt ${id}`);
  }
  const missingResult = await waitSettled(request, missingRun);
  expect(missingResult.outcome).toBe('INVALID');
  expect(missingResult.controls[0].failure_reason).toBe('MISSING');

  // --- R (referee): review card is read-only, pending items block normal end ------
  const R = await launch('R');
  await ui.loginEventAdmin(R, { ref: String(eventId), pin: '2468' });
  const reviewUrl = `http://127.0.0.1:15662/admin/events/${eventId}/runs/${bSession.runId}/review`;
  await R.page.goto(reviewUrl);
  await expect(R.page.getByRole('heading', { name: '申诉裁决' })).toBeVisible({ timeout: 20_000 });
  await expect(R.page.getByRole('heading', { name: '选手轨迹辅助参考' })).toBeVisible();
  await expect(R.page.getByRole('img', { name: /选手轨迹示意预览，共 2 段、240 个点/ })).toBeVisible({ timeout: 20_000 });
  const referenceText = await R.page.locator('main').innerText();
  expect(referenceText).toContain('选手轨迹辅助参考');
  expect(referenceText).toContain('2 段');
  expect(referenceText).toContain('240 点');
  expect(referenceText).toMatch(/断档\s*1 处/);
  const scoresBefore = verify('scores', String(bSession.runId));
  await R.page.reload();
  await expect(R.page.getByRole('img', { name: /选手轨迹示意预览，共 2 段、240 个点/ })).toBeVisible({ timeout: 20_000 });
  expect(verify('scores', String(bSession.runId))).toBe(scoresBefore);

  // End is blocked while appeal and clock review are pending.
  await R.page.goto(`http://127.0.0.1:15662/admin/events/${eventId}/end`);
  await expect(R.page.getByRole('button', { name: '正常关赛' })).toBeVisible({ timeout: 20_000 });
  await expect(R.page.getByRole('button', { name: '正常关赛' })).toBeDisabled();
  const blockedText = await R.page.locator('main').innerText();
  expect(blockedText).toContain('待处理申诉');
  expect(blockedText).toContain('待核时');
  expect(blockedText).toContain('林晓');
  expect(blockedText).toContain('周杰');

  // Reject the appeal with a note.
  await R.page.goto(reviewUrl);
  await expect(R.page.getByRole('heading', { name: '申诉裁决' })).toBeVisible({ timeout: 20_000 });
  await R.page.getByRole('button', { name: '驳回申诉' }).click();
  const resolveDialog = R.page.getByRole('dialog');
  await expect(resolveDialog).toContainText('林晓');
  await resolveDialog.locator('#resolve-note').fill('原片失焦且无有效定位，维持打卡无效。');
  await resolveDialog.getByRole('button', { name: '确认驳回' }).click();
  await expect(R.page.getByText('申诉已驳回，成绩维持无效。')).toBeVisible({ timeout: 15_000 });

  // Approve the clock review with a corrected duration, then the athlete confirms.
  await R.page.goto(`http://127.0.0.1:15662/admin/events/${eventId}/clock-reviews`);
  await R.page.getByRole('button', { name: '批准核时' }).first().click();
  const clockDialog = R.page.getByRole('dialog');
  await expect(clockDialog).toContainText('周杰');
  await clockDialog.locator('#clock-approve-duration').fill('2:10.0');
  await clockDialog.getByRole('button', { name: '确认核准' }).click();
  await expect(R.page.getByText('已处理', { exact: true })).toHaveCount(1, { timeout: 15_000 });
  await apiOk(await request.post(`${API}/runs/${clockRun.runId}/confirm`, {
    headers: auth(clockRun.token),
  }), 'clock confirm');

  // Normal end succeeds after pending items are cleared and review windows lapse.
  await R.page.goto(`http://127.0.0.1:15662/admin/events/${eventId}/end`);
  const refresh = R.page.getByRole('button', { name: '刷新关赛预览' });
  await refresh.click();
  await expect(R.page.getByRole('button', { name: '正常关赛' })).toBeEnabled({ timeout: 15_000 });
  await R.page.getByRole('button', { name: '正常关赛' }).click();
  await R.page.getByRole('dialog').getByRole('button', { name: '确认正常关赛' }).click();
  await expect(R.page.getByText('赛事已结束，排行榜已锁定。')).toBeVisible({ timeout: 20_000 });

  // --- W (coach web): history stats + mixed-mode filter ---------------------------
  const W = await launch('W');
  await ui.loginWebAdmin(W);
  const historyResponse = W.page.waitForResponse((response) =>
    response.url().includes(`/admin/events/${eventId}/history`) && response.ok());
  await W.page.goto(`http://127.0.0.1:15661/history/${eventId}`);
  const history = await (await historyResponse).json();
  writeFileSync(artifact('history.json'), JSON.stringify(history));
  await expect(W.page.getByRole('heading', { name: '点位通过率统计' })).toBeVisible({ timeout: 20_000 });
  await expect(W.page.getByRole('heading', { name: '分段用时统计' })).toBeVisible();
  const leaderboardRows = W.page.locator('section', { has: W.page.getByRole('heading', { name: '最终排行榜' }) })
    .locator('tbody tr');
  const allRunsCard = W.page.locator('section[aria-labelledby="history-all-runs-title"]');
  const allRunRows = allRunsCard.locator('tbody tr');
  await expect(leaderboardRows).toHaveCount(3);
  await expect(allRunRows).toHaveCount(5);
  await expect(allRunsCard).toContainText('林晓');
  await expect(allRunsCard).toContainText('孙浩');
  const all = W.page.getByRole('button', { name: '全部 (5)' });
  const lightweight = W.page.getByRole('button', { name: '轻量模式 (3)' });
  const member = W.page.getByRole('button', { name: '队员模式 (2)' });
  await lightweight.click();
  await expect(lightweight).toHaveAttribute('aria-pressed', 'true');
  await expect(leaderboardRows).toHaveCount(2);
  await expect(allRunRows).toHaveCount(3);
  for (let index = 0; index < 2; index += 1) await expect(leaderboardRows.nth(index)).toContainText('轻量模式');
  await member.click();
  await expect(member).toHaveAttribute('aria-pressed', 'true');
  await expect(leaderboardRows).toHaveCount(1);
  await expect(allRunRows).toHaveCount(2);
  await expect(leaderboardRows.first()).toContainText('队员模式');
  await expect(leaderboardRows.first()).toContainText('A组');
  await all.click();
  await expect(leaderboardRows).toHaveCount(3);
  await expect(allRunRows).toHaveCount(5);
  const historyText = await W.page.locator('main').innerText();
  expect(historyText).toContain('补拍采纳');
  expect(historyText).toContain('缺件');

  verify('s04', String(eventId));
  done('S04', ['W01', 'W02', 'W03', 'W04', 'M15'], {
    event: eventId, retake: '陈晨', appealed: '林晓', clock_reviewed: '周杰',
    natural_drift: '吴瑶', missing: '孙浩', track_segments: 2, track_break: 1,
  });
}
