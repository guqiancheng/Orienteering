import { test, expect, done } from './observations';
import { artifact, fixture, otherBackend, verify } from './observations';
import { actorLauncher, finishRace, hold, punchControl, type Actor } from './browser-device';
import * as ui from './actors';
import { seedOpenEvent, seedPeerServer } from './scenario-data';
import type { APIRequestContext } from '@playwright/test';

async function runGuestValid(actor: Actor) {
  await ui.startRace(actor);
  await punchControl(actor, artifact('A7.jpg'));
  await punchControl(actor, artifact('T4.jpg'));
  await finishRace(actor);
  await ui.waitResultSettled(actor, 'VALID');
}

test('s02 未关赛返主页/注销失效/历史隔离/离线退赛', async ({ request }) => {
  const actors: Actor[] = [];
  try {
    await runExitScenario(request, actorLauncher(actors));
  } finally {
    for (const actor of actors) await actor.close();
  }
});

async function runExitScenario(request: APIRequestContext, launch: ReturnType<typeof actorLauncher>) {
  fixture('photo');
  const seed = await seedOpenEvent(request);
  await seedPeerServer(request);

  // --- A (member 陈晨): finish -> return home -> resume -> confirm -----------------
  const A = await launch('A');
  await ui.loginAthlete(A, 'S01001', '2468');
  await ui.joinByCode(A, seed.joinCode);
  await ui.joinAsMember(A, '陈晨', 'S01001');
  await ui.startRace(A);
  await punchControl(A, artifact('A7.jpg'));
  await punchControl(A, artifact('T4.jpg'));
  await finishRace(A);
  await ui.waitResultSettled(A, 'VALID');
  await expect(A.page.getByRole('button', { name: '确认成绩', exact: true })).toBeEnabled();
  await ui.returnToMemberHub(A);
  await expect(A.page.getByText('进行中的参赛记录')).toBeVisible();
  await expect(A.page.getByText(`陈晨 · 参赛号`)).toBeVisible();
  await A.page.getByRole('button', { name: '返回候赛继续参赛记录' }).click();
  await A.page.waitForURL('**/lobby');
  await A.page.getByRole('button', { name: '查看成绩', exact: true }).click();
  await A.page.waitForURL('**/result');
  await expect(A.page.getByText('成绩有效', { exact: true }).first()).toBeVisible();
  await expect(A.page.getByRole('button', { name: '确认成绩', exact: true })).toBeEnabled();
  await ui.confirmResult(A);

  // Same person, same server, re-login shows own history only.
  await ui.logoutMember(A);
  await ui.loginAthlete(A, 'S01001', '2468');
  await expect(A.page.getByText(seed.eventName).first()).toBeVisible();
  await expect(A.page.getByText('1 条', { exact: true })).toBeVisible();
  await expect(A.page.getByText('正式赛').first()).toBeVisible();
  await expect(A.page.getByText('队员模式').first()).toBeVisible();

  // Other server isolation: same account sees the other server's own record only.
  await ui.switchServer(A, otherBackend);
  await ui.loginAthlete(A, 'S01001', '2468');
  await expect(A.page.getByText('S02 异服赛事').first()).toBeVisible({ timeout: 20_000 });
  await expect(A.page.getByText(seed.eventName)).toHaveCount(0);
  await expect(A.page.getByText('1 条', { exact: true })).toBeVisible();
  await ui.switchServer(A, null);
  await ui.loginAthlete(A, 'S01001', '2468');
  await expect(A.page.getByText(seed.eventName).first()).toBeVisible({ timeout: 20_000 });
  await expect(A.page.getByText('S02 异服赛事')).toHaveCount(0);

  // --- B (member 林晓): other account cannot see A; logout clears operation rights ----
  const B = await launch('B');
  await ui.loginAthlete(B, 'S01002', '2468');
  await expect(B.page.getByText('林晓').first()).toBeVisible();
  await expect(B.page.getByText('0 条', { exact: true })).toBeVisible();
  await expect(B.page.getByText(/暂无正式赛或训练记录/)).toBeVisible();
  await ui.joinByCode(B, seed.joinCode);
  await ui.joinAsMember(B, '林晓', 'S01002');
  await ui.startRace(B);
  await punchControl(B, artifact('blur.jpg'));
  await punchControl(B, artifact('T4.jpg'));
  await finishRace(B);
  await ui.waitResultSettled(B, 'INVALID');
  // Invalid result: appeal stays reachable after returning home and resuming.
  await expect(B.page.getByRole('button', { name: '提交申诉', exact: true })).toBeEnabled();
  await ui.returnToMemberHub(B);
  await B.page.getByRole('button', { name: '返回候赛继续参赛记录' }).click();
  await B.page.waitForURL('**/lobby');
  await B.page.getByRole('button', { name: '查看成绩', exact: true }).click();
  await B.page.waitForURL('**/result');
  await expect(B.page.getByText('成绩无效', { exact: true }).first()).toBeVisible();
  await expect(B.page.getByRole('button', { name: '提交申诉', exact: true })).toBeEnabled();
  // Logout on another record without confirming, then re-login: no operation rights remain.
  await ui.logoutMember(B);
  await ui.loginAthlete(B, 'S01002', '2468');
  await expect(B.page.getByText('1 条', { exact: true })).toBeVisible();
  await expect(B.page.getByText('进行中的参赛记录')).toHaveCount(0);
  await expect(B.page.getByText('返回候赛继续参赛记录')).toHaveCount(0);
  await B.page.goto('http://127.0.0.1:15662/result');
  await B.page.waitForTimeout(1200);
  await expect(B.page.getByRole('button', { name: '确认成绩', exact: true })).toHaveCount(0);
  await expect(B.page.getByRole('button', { name: '提交申诉', exact: true })).toHaveCount(0);

  // --- D (guest 周杰): payload-complete leave never sends exit ------------------------
  const D = await launch('D');
  await ui.joinByCode(D, seed.joinCode);
  await ui.joinAsGuest(D, '周杰');
  await runGuestValid(D);
  await expect(D.page.getByText('成绩有效', { exact: true }).first()).toBeVisible();
  await D.page.getByRole('button', { name: '重跑或退出比赛' }).click();
  await expect(D.page.getByRole('dialog')).toBeVisible();
  await expect(D.page.getByRole('dialog')).toContainText('确认重跑或退出比赛？');
  // Releasing before the full 3 s must cancel the hold without leaving or calling exit.
  await hold(D.page, '确认退出（长按 3 秒）', 1_000);
  await expect(D.page.getByRole('dialog')).toBeVisible();
  expect(D.page.url()).not.toMatch(/\/join$/);
  await hold(D.page, '确认退出（长按 3 秒）');
  await D.page.waitForURL('**/join', { timeout: 20_000 });
  await D.page.waitForTimeout(500);
  expect(D.requests.filter((url) => url.includes('/exit'))).toEqual([]);

  // --- C (guest 孙浩): offline abandon -> cold open stays -> back online auto dequeues -
  const C = await launch('C');
  await ui.joinByCode(C, seed.joinCode);
  await ui.joinAsGuest(C, '孙浩');
  await ui.startRace(C);
  await punchControl(C, artifact('A7.jpg'));
  // Network loss: every API request fails while the local app shell keeps running.
  const dropApi = (route: { abort: (reason: string) => Promise<void> }) => route.abort('failed');
  await C.context.route('**/api/v1/**', dropApi);
  await hold(C.page, '放弃比赛（长按 3 秒）');
  await C.page.waitForURL('**/upload', { timeout: 20_000 });
  await expect(C.page.getByText('已弃权').first()).toBeVisible();
  await expect(C.page.getByText('本机已停表').first()).toBeVisible();
  await expect(C.page.getByText('已收到停表回执')).toHaveCount(0);
  // Cold open still shows the abandoned local record and never resurrects the race.
  await C.page.reload();
  await expect(C.page).toHaveURL(/\/upload$/);
  await expect(C.page.getByText('已弃权').first()).toBeVisible();
  await expect(C.page.getByRole('button', { name: '完成打卡并停表（长按 3 秒）' })).toHaveCount(0);
  await expect(C.page.getByText('已收到停表回执')).toHaveCount(0);
  await C.context.unroute('**/api/v1/**', dropApi);
  // Back online: retry timer flushes the pending ABANDONED finish automatically.
  await expect(C.page.getByText('已收齐').first()).toBeVisible({ timeout: 45_000 });
  await expect(C.page.getByText('已收到停表回执').first()).toBeVisible();

  // Lightweight never gets a local history slot.
  const guestHistoryKeys = await C.page.evaluate(() =>
    Object.keys(localStorage).filter((key) => /athlete.?history|athlete.?session/i.test(key)));
  expect(guestHistoryKeys).toEqual([]);
  await C.page.goto('http://127.0.0.1:15662/hub');
  await C.page.waitForTimeout(800);
  await expect(C.page).toHaveURL(/\/join$/);

  verify('s02', String(seed.eventId));
  done('S02', ['M07', 'M08', 'M09', 'M10', 'M11', 'F08'], {
    event: seed.eventId, confirmed: '陈晨', logged_out: '林晓', abandoned: '孙浩',
    payload_complete_leave: '周杰', other_server: 'S02 异服赛事',
  });
}
