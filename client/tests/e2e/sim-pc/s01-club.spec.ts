import { test, expect, done } from './observations';
import { artifact, fixture, verify } from './observations';
import { actorLauncher, finishRace, punchControl, type Actor } from './browser-device';
import * as ui from './actors';
import { API, ADMIN_PASSWORD, ROUTE, buildRoutePoints, makeBaseMapPng } from '../v2-pre-device-gates.fixtures';
import { writeFileSync } from 'node:fs';
import type { APIRequestContext } from '@playwright/test';

const IMAGE_WIDTH = 960;
const IMAGE_HEIGHT = 640;
const IMAGE_SCALE = 1.2;
const ORIGIN_PX = { x: 150, y: 480 };
const ORIGIN_WGS = { lng: 116.3, lat: 40.0 };

function pixelFraction(lng: number, lat: number) {
  const east = (lng - ORIGIN_WGS.lng) * 111_320 * Math.cos((ORIGIN_WGS.lat * Math.PI) / 180);
  const north = (lat - ORIGIN_WGS.lat) * 110_540;
  return {
    x: Number(((ORIGIN_PX.x + east * IMAGE_SCALE) / IMAGE_WIDTH).toFixed(6)),
    y: Number(((ORIGIN_PX.y - north * IMAGE_SCALE) / IMAGE_HEIGHT).toFixed(6)),
  };
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

test('s01 社团 CSV/素材库/扫码/混排', async ({ request }) => {
  const actors: Actor[] = [];
  try {
    await runClubScenario(request, actorLauncher(actors));
  } finally {
    for (const actor of actors) await actor.close();
  }
});

async function runClubScenario(request: APIRequestContext, launch: ReturnType<typeof actorLauncher>) {
  const admin = await launch('W');
  await ui.loginWebAdmin(admin, { wrongFirst: true });
  const web = admin.page;

  // Prerequisite asset in the online basemap library, uploaded through the public admin API.
  const login = await request.post(`${API}/admin/login`, { data: { password: ADMIN_PASSWORD } });
  expect(login.ok()).toBeTruthy();
  const adminToken = (await login.json()).token as string;
  const asset = await request.post(`${API}/admin/map-library`, {
    headers: bearer(adminToken),
    multipart: {
      name: 'S01 社团底图',
      render_mode: 'BASE_MAP',
      file: { name: 'club.png', mimeType: 'image/png', buffer: makeBaseMapPng() },
    },
  });
  expect(asset.ok(), await asset.text()).toBeTruthy();

  // M01 / W01: Excel-style UTF-8 BOM CSV import with spaces, duplicate, bad PIN, empty group.
  fixture('csv');
  await web.goto('http://127.0.0.1:15661/athletes');
  await web.getByRole('button', { name: '批量导入队员', exact: true }).click();
  await web.locator('#athlete-csv-file').setInputFiles(artifact('s01-import.csv'));
  await web.getByRole('button', { name: '开始导入' }).click();
  await expect(web.getByRole('status')).toContainText(
    'CSV 导入完成：共 5 行，创建 3 人，跳过 0 行，错误 2 行。',
  );
  await expect(web.locator('[data-import-status="CREATED"]')).toHaveCount(3);
  await expect(web.locator('[data-import-status="ERROR"]')).toHaveCount(2);
  await expect(web.locator('[data-import-status="ERROR"]').filter({
    hasText: 'pin must be between 4 and 32 characters',
  })).toHaveCount(1);
  await expect(web.locator('[data-import-status="ERROR"]').filter({
    hasText: 'duplicate member_code in CSV',
  })).toHaveCount(1);
  for (const text of ['陈晨', '林晓', '无组散员']) {
    await expect(web.locator('tr[data-athlete-id]').filter({ hasText: text })).toBeVisible();
  }
  await expect(web.locator('tr[data-athlete-id]')).toHaveCount(3);
  await expect(web.getByText('显示 3 / 3 名队员', { exact: true })).toBeVisible();

  // Create an IMAGE event through the real web form.
  await web.goto('http://127.0.0.1:15661/events');
  await web.getByRole('button', { name: '新建赛事' }).click();
  await web.waitForURL('**/events/new');
  await web.locator('#event-name').fill('S01 社团混排定向');
  await web.locator('#event-gps-radius').fill('25');
  await web.locator('#event-admin-pin').fill('2468');
  await web.locator('#event-max-runners').fill('6');
  await web.getByRole('radio', { name: /图片底图模式/ }).check();
  await web.getByRole('button', { name: '创建草稿' }).click();
  await web.waitForURL(/\/events\/\d+$/);
  const eventId = Number(web.url().split('/').pop());
  writeFileSync(artifact('event-id.txt'), String(eventId));

  // Import the online-library asset into the event through the real dialog.
  await web.getByRole('button', { name: '从线上底图库导入' }).click();
  const libraryDialog = web.getByRole('dialog');
  await expect(libraryDialog).toBeVisible();
  const card = libraryDialog.getByRole('article').filter({ hasText: 'S01 社团底图' });
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: '导入此图到当前赛事' }).click();
  await expect(web.getByText(/已从线上底图库导入「S01 社团底图」/)).toBeVisible();
  await expect(libraryDialog).toBeHidden();

  // Survey points arrive through the real survey API; the route is bound in the real editor UI.
  const session = await request.post(`${API}/events/${eventId}/admin-session`, { data: { pin: '2468' } });
  expect(session.ok(), await session.text()).toBeTruthy();
  const eventAdminToken = (await session.json()).admin_token as string;
  const routePoints = buildRoutePoints(Date.now());
  const survey = await request.post(`${API}/events/${eventId}/survey-collections`, {
    headers: bearer(eventAdminToken),
    data: {
      batch_id: `s01-batch-${Date.now()}`,
      name: 'S01 实测控制点',
      points: routePoints.map(({ client_point_id, seq, lng_wgs84, lat_wgs84, accuracy_m, captured_at_device, note }) => ({
        client_point_id, seq, lng_wgs84, lat_wgs84, accuracy_m, captured_at_device, note,
      })),
    },
  });
  expect(survey.ok(), await survey.text()).toBeTruthy();

  await web.goto(`http://127.0.0.1:15661/events/${eventId}/course`);
  const viewport = web.getByTestId('image-editor-viewport');
  const image = viewport.locator('img');
  await expect(image).toBeVisible({ timeout: 20_000 });
  const place = async (kindLabel: string, lng: number, lat: number, bindNote: string, bindLabel: string) => {
    await web.getByRole('group', { name: '放置点位类型' }).getByRole('button', { name: kindLabel, exact: true }).click();
    await image.scrollIntoViewIfNeeded();
    const box = await image.boundingBox();
    if (!box) throw new Error('stage image has no box');
    const fraction = pixelFraction(lng, lat);
    await web.mouse.click(box.x + fraction.x * box.width, box.y + fraction.y * box.height);
    const select = web.getByRole('button', { name: `${bindLabel}真实坐标绑定`, exact: true });
    await select.click();
    await web.getByRole('option', { name: bindNote }).click();
    await expect(select).toContainText(bindNote);
  };
  await place('起点', ROUTE.start.lng, ROUTE.start.lat, '· 起点（', '起点');
  await place('打卡点', ROUTE.controls[0].lng, ROUTE.controls[0].lat, '· 控制点 A7（', '第 1 点');
  await place('打卡点', ROUTE.controls[1].lng, ROUTE.controls[1].lat, '· 控制点 T4（', '第 2 点');
  await place('终点', ROUTE.finish.lng, ROUTE.finish.lat, '· 终点（', '终点');
  await web.getByRole('button', { name: /^(保存草稿|正在保存草稿…)$/ }).click();
  await expect(web.getByText(/全部已绑定真实坐标/)).toBeVisible({ timeout: 20_000 });
  // The editor assigns control codes on first save; photos carry those exact codes.
  await expect
    .poll(async () => (await web.getByTestId('image-point-code').allInnerTexts()).map((t) => t.trim()).filter(Boolean).length)
    .toBe(2);
  const controlCodes = (await web.getByTestId('image-point-code').allInnerTexts())
    .map((t) => t.trim()).filter(Boolean);
  expect(controlCodes[0]).not.toBe(controlCodes[1]);

  // Render + publish through the real artifact panel, then capture the actual join QR.
  await web.goto(`http://127.0.0.1:15661/events/${eventId}`);
  await web.getByRole('button', { name: '生成整套产物' }).click();
  await expect(web.getByTestId('artifact-action-notice')).toContainText('生成整套产物', { timeout: 60_000 });
  await web.getByRole('button', { name: '发布赛事' }).click();
  await expect(web.getByRole('dialog')).toBeVisible();
  await web.getByRole('button', { name: '确认发布' }).click();
  const published = web.getByTestId('published-entry');
  await expect(published).toBeVisible({ timeout: 30_000 });
  const joinCode = (await web.getByTestId('join-code').innerText()).trim();
  expect(joinCode).toMatch(/^[A-Z0-9]{6}$/);
  const qrImage = web.getByTestId('join-qr-image');
  await expect(qrImage).toBeVisible({ timeout: 20_000 });
  const qrBase64 = await web.evaluate(async () => {
    const element = document.querySelector('[data-testid="join-qr-image"]') as HTMLImageElement | null;
    if (!element) throw new Error('join QR image missing');
    const bytes = new Uint8Array(await (await fetch(element.src)).arrayBuffer());
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  });
  writeFileSync(artifact('join.png'), Buffer.from(qrBase64, 'base64'));
  fixture('qr', 'join.png', 'input.y4m');
  fixture('photo', controlCodes[0], controlCodes[1]);

  // Two independent devices decode the real QR video and join.
  const member = await launch('A', { videoFile: artifact('input.y4m') });
  const guest = await launch('C', { videoFile: artifact('input.y4m') });
  await ui.loginAthlete(member, 'S01001', '2468');
  await expect(member.page.getByText('陈晨').first()).toBeVisible();
  await expect(member.page.getByText('队员编号 S01001 · A组')).toBeVisible();
  await ui.scanJoinQr(member, joinCode);
  await expect(member.page.getByText('S01 社团混排定向').first()).toBeVisible();
  await expect(member.page.getByRole('status').filter({ hasText: '队员模式：陈晨（S01001）' })).toContainText('A组');
  await ui.joinAsMember(member, '陈晨', 'S01001');
  const memberBib = ((await member.page.locator('main').innerText()).match(/参赛号\s*(\d{3})/) ?? [])[1];
  expect(memberBib).toBeTruthy();
  await expect(member.page.getByText(new RegExp(`陈晨 · 参赛号 ${memberBib}`)).first()).toBeVisible();

  await ui.scanJoinQr(guest, joinCode);
  expect(await guest.page.locator('#join-code').inputValue()).toBe(joinCode);
  await ui.joinAsGuest(guest, '赵敏');
  const guestBib = ((await guest.page.locator('main').innerText()).match(/参赛号\s*(\d{3})/) ?? [])[1];
  expect(guestBib).toBeTruthy();
  expect(guestBib).not.toBe(memberBib);

  for (const [actor, bib] of [[member, memberBib], [guest, guestBib]] as const) {
    await ui.startRace(actor);
    await expect(actor.page.getByText(`已拍 0/2`)).toBeVisible();
    await punchControl(actor, artifact(`${controlCodes[0]}.jpg`));
    await expect(actor.page.getByText('已拍 1/2')).toBeVisible();
    await punchControl(actor, artifact(`${controlCodes[1]}.jpg`));
    await expect(actor.page.getByText('已拍 2/2')).toBeVisible();
    await finishRace(actor);
    await ui.waitResultSettled(actor, 'VALID');
    await expect(actor.page.getByText(new RegExp(`参赛号 ${bib}`)).first()).toBeVisible();
    await ui.confirmResult(actor);
  }

  // Players never receive map artifacts.
  const playerArtifacts = [...member.requests, ...guest.requests].filter((url) =>
    /artifacts|base-image|map-library|join-qr|map_player|map_staff|cards\.pdf|\/admin\//.test(url));
  expect(playerArtifacts).toEqual([]);

  // Referee logs in with a wrong PIN first, retries, then ends the event normally.
  const referee = await launch('R');
  await ui.loginEventAdmin(referee, { ref: String(eventId), pin: '2468', wrongPinFirst: true });
  await referee.page.goto(`http://127.0.0.1:15662/admin/events/${eventId}/monitor`);
  await expect(referee.page.getByText(/陈晨/).first()).toBeVisible();
  await expect(referee.page.getByText(/赵敏/).first()).toBeVisible();
  await referee.page.goto(`http://127.0.0.1:15662/admin/events/${eventId}/end`);
  await expect(referee.page.getByRole('button', { name: '正常关赛' })).toBeEnabled({ timeout: 20_000 });
  await referee.page.getByRole('button', { name: '正常关赛' }).click();
  await referee.page.getByRole('dialog').getByRole('button', { name: '确认正常关赛' }).click();
  await expect(referee.page.getByText('赛事已结束，排行榜已锁定。')).toBeVisible({ timeout: 20_000 });

  // W01 mixed leaderboard + badges in the real history page.
  const historyResponse = web.waitForResponse((r) => r.url().includes(`/admin/events/${eventId}/history`) && r.ok());
  await web.goto(`http://127.0.0.1:15661/history/${eventId}`);
  await historyResponse;
  const historyPageText = await web.locator('main').innerText();
  expect(historyPageText).toContain('陈晨');
  expect(historyPageText).toContain('赵敏');
  expect(historyPageText).toContain('队员模式');
  expect(historyPageText).toContain('轻量模式');
  expect(historyPageText).toContain('A组');
  const memberRow = web.locator('tr').filter({ hasText: '陈晨' }).first();
  await expect(memberRow).toContainText(memberBib);
  await expect(memberRow).toContainText('队员模式');
  await expect(memberRow).toContainText('A组');
  await expect(web.locator('tr').filter({ hasText: '赵敏' }).first()).toContainText('轻量模式');

  // R's leaderboard shows both modes in the same ranking.
  await referee.page.goto(`http://127.0.0.1:15662/admin/events/${eventId}/leaderboard`);
  await expect(referee.page.getByText(/陈晨（A组）|陈晨/).first()).toBeVisible();
  await expect(referee.page.getByText(/赵敏/).first()).toBeVisible();

  verify('s01', String(eventId), controlCodes.join(','));
  done('S01', ['W01', 'M01', 'M02', 'M03', 'M04', 'M06'], {
    join_code: joinCode, event: eventId, member_bib: memberBib, guest_bib: guestBib,
    member_mode: 'MEMBER', guest_mode: 'LIGHTWEIGHT', qr_decoded_on: 2,
  });
}
