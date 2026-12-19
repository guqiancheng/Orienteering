import { type APIRequestContext } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { API, ADMIN_PASSWORD, ROUTE, buildRoutePoints, buildTrackBody, makeBaseMapPng, seedV2Scenario } from '../v2-pre-device-gates.fixtures';
import { artifact, fixture, otherBackend, verify, expect } from './observations';

export const auth = (token: string) => ({ Authorization: 'Bearer ' + token });
// The server normalises and re-encodes uploads, so verify import through the
// server's own digest, PNG header/decoded dimensions and decoded pixel parity.
export async function library(request: APIRequestContext, token: string) {
  const source = makeBaseMapPng();
  const response = await request.post(API + '/admin/map-library', {
    headers: auth(token), multipart: { name: '公园社团底图', render_mode: 'BASE_MAP',
      file: { name: 'park.png', mimeType: 'image/png', buffer: source } },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  const asset = await response.json();
  const image = await request.get(asset.image_url, { headers: auth(token) });
  expect(image.ok()).toBeTruthy();
  const saved = await image.body();
  expect(asset.mime_type).toBe('image/png');
  expect([asset.width_px, asset.height_px]).toEqual([960, 640]);
  expect(saved.length).toBe(asset.size_bytes);
  expect(createHash('sha256').update(saved).digest('hex')).toBe(asset.sha256);
  writeFileSync(artifact('library-source.png'), source);
  writeFileSync(artifact('library-saved.png'), saved);
  const decoded = JSON.parse(verify('png', 'library-source.png', 'library-saved.png', asset.sha256));
  expect(decoded).toMatchObject({ width: 960, height: 640, pixels: 'identical' });
  return { asset, bytes: saved };
}

// Specialise the fixture's *inputs* before submitting them to the real API.
export async function history(request: APIRequestContext, special = false) {
  fixture('photo');
  const proxy = new Proxy(request, {
    get(target, key) {
      if (key === 'post') return (url: string, opts: any) => {
        if (special && opts?.data?.player_name) {
          const names = new Map([['王强', '+小林'], ['赵敏', '王"强,甲']]);
          opts.data.player_name = names.get(opts.data.player_name) ?? opts.data.player_name;
        }
        return target.post(url, opts);
      };
      if (key === 'put') return (url: string, opts: any) => {
        if (opts.multipart?.photo) {
          opts.multipart.photo.buffer = readFileSync(artifact(opts.multipart.seq === '1' ? 'A7.jpg' : 'T4.jpg'));
        }
        return target.put(url, opts);
      };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return seedV2Scenario(proxy);
}

const ok = async (response: any, label: string) => {
  if (!response.ok()) throw new Error(`${label} failed (${response.status()}): ${await response.text()}`);
  return response;
};

const IMAGE_WIDTH = 960;
const IMAGE_HEIGHT = 640;
function pixelCenter(lng: number, lat: number) {
  const eastM = (lng - 116.3) * 111_320 * Math.cos((40.0 * Math.PI) / 180);
  const northM = (lat - 40.0) * 110_540;
  return {
    x: Number(((150 + eastM * 1.2) / IMAGE_WIDTH).toFixed(6)),
    y: Number(((480 - northM * 1.2) / IMAGE_HEIGHT).toFixed(6)),
  };
}

export interface OpenEvent {
  base: string;
  eventId: number;
  joinCode: string;
  eventName: string;
  adminToken: string;
  eventAdminToken: string;
  members: Array<{ id: number; member_code: string; name: string; group_name: string; token: string }>;
}

/** Seed a published, still-open IMAGE event with the two member accounts. */
export async function seedOpenEvent(
  request: APIRequestContext,
  base = '',
  eventName = 'S02 社团开放赛',
): Promise<OpenEvent> {
  const login = await ok(await request.post(`${base}${API}/admin/login`, {
    data: { password: ADMIN_PASSWORD },
  }), 'admin login');
  const adminToken = (await login.json()).token as string;
  const headers = auth(adminToken);
  const created = await ok(await request.post(`${base}${API}/admin/events`, {
    headers,
    data: { name: eventName, admin_pin: '2468', max_runners: 10, gps_radius_m: 25, map_mode: 'IMAGE' },
  }), 'create event');
  const eventId = (await created.json()).id as number;
  await ok(await request.post(`${base}${API}/admin/events/${eventId}/base-image`, {
    headers,
    multipart: {
      file: { name: 'map.png', mimeType: 'image/png', buffer: makeBaseMapPng() },
      render_mode: 'BASE_MAP',
    },
  }), 'base image');
  const session = await ok(await request.post(`${base}${API}/events/${eventId}/admin-session`, {
    data: { pin: '2468' },
  }), 'event admin session');
  const eventAdminToken = (await session.json()).admin_token as string;
  const routePoints = buildRoutePoints(Date.now() - 300_000);
  const survey = await ok(await request.post(`${base}${API}/events/${eventId}/survey-collections`, {
    headers: auth(eventAdminToken),
    data: { batch_id: `sim-survey-${Date.now()}`, name: 'SIM 控制点', points: routePoints },
  }), 'survey');
  const collectionId = (await survey.json()).collection_id as number;
  const collection = await ok(await request.get(
    `${base}${API}/events/${eventId}/survey-collections/${collectionId}`,
    { headers: auth(eventAdminToken) },
  ), 'get survey');
  const surveyPoints = (await collection.json()).points as Array<{ id: number; client_point_id: string }>;
  const surveyId = new Map(surveyPoints.map((point) => [point.client_point_id, point.id]));
  await ok(await request.put(`${base}${API}/admin/events/${eventId}/course/image-points`, {
    headers,
    data: {
      points: [
        { kind: 'START', ...pixelCenter(ROUTE.start.lng, ROUTE.start.lat), survey_point_id: surveyId.get('pt-start') },
        {
          kind: 'CONTROL', ...pixelCenter(ROUTE.controls[0].lng, ROUTE.controls[0].lat),
          code: ROUTE.controls[0].code, survey_point_id: surveyId.get('pt-c1'),
        },
        {
          kind: 'CONTROL', ...pixelCenter(ROUTE.controls[1].lng, ROUTE.controls[1].lat),
          code: ROUTE.controls[1].code, survey_point_id: surveyId.get('pt-c2'),
        },
        { kind: 'FINISH', ...pixelCenter(ROUTE.finish.lng, ROUTE.finish.lat), survey_point_id: surveyId.get('pt-finish') },
      ],
    },
  }), 'image points');
  await ok(await request.post(`${base}${API}/admin/events/${eventId}/render`, { headers }), 'render');
  const publish = await ok(await request.post(`${base}${API}/admin/events/${eventId}/publish`, { headers }), 'publish');
  const joinCode = (await publish.json()).join_code as string;
  const csv = ['member_code,name,group_name,pin', 'S01001,陈晨,A组,2468', 'S01002,林晓,B组,2468'].join('\n');
  await ok(await request.post(`${base}${API}/admin/athletes/import`, {
    headers,
    multipart: { file: { name: 'members.csv', mimeType: 'text/csv', buffer: Buffer.from(`${csv}\n`, 'utf8') } },
  }), 'import members');
  const members: OpenEvent['members'] = [];
  for (const member of [{ member_code: 'S01001', pin: '2468' }, { member_code: 'S01002', pin: '2468' }]) {
    const response = await ok(await request.post(`${base}${API}/athlete/login`, { data: member }), 'athlete login');
    const body = await response.json();
    members.push({
      id: body.athlete.id, member_code: body.athlete.member_code,
      name: body.athlete.name, group_name: body.athlete.group_name, token: body.token,
    });
  }
  return { base, eventId, joinCode, eventName, adminToken, eventAdminToken, members };
}

/** Seed the second server with the same member and one confirmed run of its own. */
export async function seedPeerServer(request: APIRequestContext): Promise<OpenEvent> {
  const base = otherBackend;
  const seed = await seedOpenEvent(request, base, 'S02 异服赛事');
  const member = seed.members[0];
  const joined = await ok(await request.post(`${base}${API}/events/${seed.eventId}/runs`, {
    headers: auth(member.token),
    data: { player_name: '陈晨', device_id: 'peer-device-1', join_request_id: `peer-join-${Date.now()}` },
  }), 'peer join');
  const joinBody = await joined.json();
  const runId = joinBody.run_id as number;
  const runToken = joinBody.run_token as string;
  const now = Date.now() - 200_000;
  await ok(await request.post(`${base}${API}/runs/${runId}/start`, {
    headers: auth(runToken),
    data: { started_at_device: now, started_boot_id: 'boot-peer', started_elapsed_ms: 1_000 },
  }), 'peer start');
  const attemptIds = ['peer-att-1', 'peer-att-2'];
  const segmentKey = 'peer-device-1:boot-peer:0';
  await ok(await request.post(`${base}${API}/runs/${runId}/finish-intent`, {
    headers: auth(runToken),
    data: {
      type: 'FINISHED', started_at_device: now, started_boot_id: 'boot-peer', started_elapsed_ms: 1_000,
      finished_at_device: now + 150_000, finished_boot_id: 'boot-peer', finished_elapsed_ms: 151_000,
      expected_attempt_ids: attemptIds, expected_segment_keys: [segmentKey],
    },
  }), 'peer finish');
  for (let seq = 1; seq <= 2; seq += 1) {
    const control = ROUTE.controls[seq - 1];
    await ok(await request.put(`${base}${API}/runs/${runId}/attempts/${attemptIds[seq - 1]}`, {
      headers: auth(runToken),
      multipart: {
        seq: String(seq), attempt_seq: String(seq),
        captured_at_device: String(now + 60_000 * seq), captured_boot_id: 'boot-peer',
        captured_elapsed_ms: String(60_000 * seq), lng: String(control.lng), lat: String(control.lat),
        accuracy: '5.0', gps_fix_age_ms: '100', gps_provider: 'gps',
        photo: {
          name: 'attempt.jpg', mimeType: 'image/jpeg',
          buffer: readFileSync(artifact(seq === 1 ? 'A7.jpg' : 'T4.jpg')),
        },
      },
    }), `peer attempt ${seq}`);
  }
  await ok(await request.put(`${base}${API}/runs/${runId}/track`, {
    headers: auth(runToken), data: buildTrackBody(segmentKey, now, 7),
  }), 'peer track');
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await ok(await request.get(`${base}${API}/runs/${runId}/result`, {
      headers: auth(runToken),
    }), 'peer result');
    const body = await response.json();
    if (body.result_ready_at != null) {
      expect(body.outcome, JSON.stringify(body)).toBe('VALID');
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  await ok(await request.post(`${base}${API}/runs/${runId}/confirm`, { headers: auth(runToken) }), 'peer confirm');
  return seed;
}
