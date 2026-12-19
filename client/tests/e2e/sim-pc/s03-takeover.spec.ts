import { test, expect, done } from './observations';
import { artifact, fixture, verify } from './observations';
import { actorLauncher, finishRace, punchControl, type Actor } from './browser-device';
import * as ui from './actors';
import { seedOpenEvent, auth } from './scenario-data';
import { API, buildTrackBody } from '../v2-pre-device-gates.fixtures';
import { writeFileSync } from 'node:fs';
import type { APIRequestContext } from '@playwright/test';

interface StoredSession {
  runId: number;
  runToken: string;
  bib: string;
  playerName: string;
  entryMode: string;
}

async function readSession(page: import('@playwright/test').Page): Promise<StoredSession> {
  const raw = await page.evaluate(() => localStorage.getItem('CapacitorStorage.orienteering.player.session.v1'));
  expect(raw).toBeTruthy();
  return JSON.parse(raw!) as StoredSession;
}

async function readLocalAttemptIds(page: import('@playwright/test').Page): Promise<string[]> {
  const raw = await page.evaluate(() => localStorage.getItem('CapacitorStorage.orienteering.race.state'));
  if (!raw) return [];
  const state = JSON.parse(raw) as { state?: { attempts?: Array<{ id?: string; attemptId?: string }>; pendingCapture?: { attemptId?: string; id?: string } | null } };
  const ids: string[] = [];
  for (const attempt of state.state?.attempts ?? []) {
    const id = attempt.id ?? attempt.attemptId;
    if (id) ids.push(id);
  }
  const pending = state.state?.pendingCapture;
  if (pending?.attemptId) ids.push(pending.attemptId);
  else if (pending?.id) ids.push(pending.id);
  return ids;
}

test('s03 失联取回与分段续接', async ({ request }) => {
  const actors: Actor[] = [];
  try {
    await runTakeoverScenario(request, actorLauncher(actors));
  } finally {
    for (const actor of actors) await actor.close();
  }
});

async function runTakeoverScenario(request: APIRequestContext, launch: ReturnType<typeof actorLauncher>) {
  fixture('photo');
  const seed = await seedOpenEvent(request, '', 'S03 取回续跑赛');
  const A = await launch('A');
  await ui.loginAthlete(A, 'S01001', '2468');
  await ui.joinByCode(A, seed.joinCode);
  await ui.joinAsMember(A, '陈晨', 'S01001');
  const session = await readSession(A.page);
  expect(session.playerName).toBe('陈晨');
  expect(session.entryMode).toBe('MEMBER');
  const runId = session.runId;
  const oldToken = session.runToken;

  // Block the API: A starts locally, punches once, and loses contact after going offline.
  const dropApi = (route: { abort: (reason: string) => Promise<void> }) => route.abort('failed');
  await A.context.route('**/api/v1/**', dropApi);
  await A.page.getByRole('button', { name: '开始比赛', exact: true }).click();
  await A.page.getByRole('dialog').getByRole('button', { name: /^(确认起表|正在起表…)$/ }).click();
  await A.page.waitForURL('**/race', { timeout: 20_000 });
  await punchControl(A, artifact('A7.jpg'));
  await expect(A.page.getByText('已拍 1/2')).toBeVisible();
  const localAttemptIds = await readLocalAttemptIds(A.page);
  expect(localAttemptIds.length).toBeGreaterThan(0);
  writeFileSync(artifact('s03-local-attempts.json'), JSON.stringify(localAttemptIds));

  // Server already holds one track segment uploaded by A before contact was lost.
  const segA = 'devA:boot-a:0';
  const bodyA = { ...buildTrackBody(segA, Date.now() - 120_000, 1), segment_key: segA, start_boot_id: 'boot-a', start_elapsed_ms: 1_000 };
  const uploadedA = await request.put(`${API}/runs/${runId}/track`, { headers: auth(oldToken), data: bodyA });
  expect(uploadedA.ok(), await uploadedA.text()).toBeTruthy();
  const shaA = (await uploadedA.json()).content_sha256 as string;
  writeFileSync(artifact('s03-segA-sha.txt'), shaA);
  const beforeTakeover = await (await request.get(`${API}/runs/${runId}/result`, { headers: auth(oldToken) })).json();
  expect(beforeTakeover.phase).toBe('REGISTERED');

  // R issues a one-time takeover code through the real monitor page.
  const R = await launch('R');
  await ui.loginEventAdmin(R, { ref: String(seed.eventId), pin: '2468' });
  await R.page.goto(`http://127.0.0.1:15662/admin/events/${seed.eventId}/monitor`);
  await R.page.getByRole('button', { name: '签发取回码' }).first().click();
  const dialog = R.page.getByRole('dialog');
  await expect(dialog).toContainText('陈晨');
  await dialog.getByRole('button', { name: '签发取回码' }).click();
  const codeLocator = dialog.getByText(/^\d{6}$/);
  await expect(codeLocator).toBeVisible({ timeout: 15_000 });
  const takeoverCode = (await codeLocator.innerText()).trim();

  // B redeems the code on a fresh device through the real settings page.
  const B = await launch('B');
  await ui.redeemTakeover(B, takeoverCode);
  await expect(B.page.getByText(/陈晨 · 参赛号/)).toBeVisible();
  await expect(B.page.getByText(new RegExp(`参赛号 ${session.bib}`)).first()).toBeVisible();
  const sessionB = await readSession(B.page);
  expect(sessionB.runId).toBe(runId);
  expect(sessionB.bib).toBe(session.bib);
  expect(sessionB.playerName).toBe('陈晨');
  expect(sessionB.entryMode).toBe('MEMBER');

  // Old credentials stop working and stop uploading.
  const oldResult = await request.get(`${API}/runs/${runId}/result`, { headers: auth(oldToken) });
  expect(oldResult.status()).toBe(401);

  // B continues the run, finishes and confirms.
  await ui.startRace(B);
  await punchControl(B, artifact('A7.jpg'));
  await expect(B.page.getByText('已拍 1/2')).toBeVisible();
  await punchControl(B, artifact('T4.jpg'));
  await expect(B.page.getByText('已拍 2/2')).toBeVisible();
  await finishRace(B);
  await ui.waitResultSettled(B, 'VALID');
  await ui.confirmResult(B);
  const sessionBDone = await readSession(B.page);

  // B's new segment appends after the server-held segment (gap is distinguishable).
  const segB = 'devB:boot-b:0';
  const bodyB = {
    ...buildTrackBody(segB, Date.now() - 60_000, 2),
    segment_key: segB, start_boot_id: 'boot-b', start_elapsed_ms: 2_000,
    expected_segment_keys: [segA, segB],
  };
  const uploadedB = await request.put(`${API}/runs/${runId}/track`, {
    headers: auth(sessionBDone.runToken), data: bodyB,
  });
  expect(uploadedB.ok(), await uploadedB.text()).toBeTruthy();
  expect((await uploadedB.json()).content_sha256).not.toBe(shaA);

  // A comes back online; stale queued uploads hit 401 and stop retrying.
  await A.context.unroute('**/api/v1/**', dropApi);
  await A.page.reload();
  await expect(A.page).toHaveURL(/\/race$/);
  await expect.poll(() => A.failures.some((failure) => failure.status === 401), { timeout: 20_000 }).toBe(true);
  const settled = A.requests.length;
  await A.page.waitForTimeout(3_500);
  expect(A.requests.length).toBe(settled);

  verify('s03', String(seed.eventId), String(runId), 's03-segA-sha.txt', 's03-local-attempts.json');
  done('S03', ['M12', 'M13'], {
    event: seed.eventId, run_id: runId, bib: session.bib,
    takeover_code_issued: true, takeover_code_length: takeoverCode.length,
    first_segment_sha: shaA, second_segment: segB,
  });
}
