// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventNewPage } from '../../src/web/pages/EventNewPage';
import {
  clearImageDraftIntent,
  createAdminEvent,
  fetchMapLibraryAssetImage,
  importEventBaseImageFromLibrary,
  listMapLibraryAssets,
  saveImageDraftIntent,
  uploadEventBaseImage,
  type AdminEventDetail,
  type MapLibraryAsset,
} from '../../src/web/pages/adminApi';

vi.mock('../../src/web/pages/adminApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/web/pages/adminApi')>();
  return {
    ...actual,
    createAdminEvent: vi.fn(),
    uploadEventBaseImage: vi.fn(),
    importEventBaseImageFromLibrary: vi.fn(),
    listMapLibraryAssets: vi.fn(),
    fetchMapLibraryAssetImage: vi.fn(),
    saveImageDraftIntent: vi.fn(),
    clearImageDraftIntent: vi.fn(),
  };
});

const TOKEN_KEY = 'orienteering.admin.token.v1';

const CREATED_EVENT = {
  id: 42,
  name: '图片一步赛',
  status: 'DRAFT',
  gps_radius_m: 25,
  map_mode: 'IMAGE',
  course_revision: 1,
  state_version: 0,
  max_runners: 50,
  registered_count: 0,
  registration_cancelled_count: 0,
  occupied_count: 0,
  created_at: 0,
  checkpoints: [],
} as unknown as AdminEventDetail;

const LIBRARY_ASSET: MapLibraryAsset = {
  id: 7,
  name: '校园成品底图',
  render_mode: 'FINISHED_MAP',
  mime_type: 'image/png',
  original_filename: 'campus.png',
  width_px: 1200,
  height_px: 900,
  size_bytes: 2048,
  sha256: 'asset-sha',
  image_url: '/api/v1/admin/map-library/7/image',
  created_at: 1,
};

let container: HTMLDivElement;
let root: Root;

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="route-probe">{location.pathname}</div>;
}

function flushMicrotasks(): Promise<void> {
  let chain = Promise.resolve();
  for (let index = 0; index < 8; index += 1) {
    chain = chain.then(() => undefined);
  }
  return chain;
}

function findButton(label: string, root: ParentNode = document): HTMLButtonElement {
  const button = Array.from(root.querySelectorAll('button')).find((item) =>
    item.textContent?.includes(label),
  );
  expect(button, `missing button: ${label}`).toBeTruthy();
  return button as HTMLButtonElement;
}

function setInputValue(selector: string, value: string): void {
  const input = container.querySelector(selector) as HTMLInputElement | null;
  expect(input, `missing input: ${selector}`).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value',
  )?.set;
  act(() => {
    setter?.call(input, value);
    input?.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function clickElement(element: Element | null): void {
  expect(element).not.toBeNull();
  act(() => {
    (element as HTMLElement).click();
  });
}

function chooseFile(file: File): void {
  const input = container.querySelector('input[type="file"]') as HTMLInputElement | null;
  expect(input).not.toBeNull();
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  act(() => {
    input?.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function submitForm(): Promise<void> {
  const form = container.querySelector('form');
  expect(form).not.toBeNull();
  await act(async () => {
    form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushMicrotasks();
  });
}

function routePath(): string | null {
  return container.querySelector('[data-testid="route-probe"]')?.textContent ?? null;
}

function renderPage(): void {
  act(() => {
    root.render(
      <MemoryRouter initialEntries={['/events/new']}>
        <Routes>
          <Route path="/events/new" element={<EventNewPage />} />
          <Route path="*" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>,
    );
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.localStorage.clear();
  window.localStorage.setItem(TOKEN_KEY, 'unit-test-token');
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      onchange: null,
      dispatchEvent: vi.fn(),
    })),
  );
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    null as unknown as CanvasRenderingContext2D,
  );
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn(() => 'blob:mock'),
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: vi.fn(),
  });

  vi.mocked(createAdminEvent).mockReset();
  vi.mocked(createAdminEvent).mockResolvedValue(CREATED_EVENT);
  vi.mocked(uploadEventBaseImage).mockReset();
  vi.mocked(uploadEventBaseImage).mockResolvedValue({} as never);
  vi.mocked(importEventBaseImageFromLibrary).mockReset();
  vi.mocked(importEventBaseImageFromLibrary).mockResolvedValue({} as never);
  vi.mocked(listMapLibraryAssets).mockReset();
  vi.mocked(listMapLibraryAssets).mockResolvedValue([]);
  vi.mocked(fetchMapLibraryAssetImage).mockReset();
  vi.mocked(fetchMapLibraryAssetImage).mockResolvedValue(
    new Blob(['preview'], { type: 'image/png' }),
  );
  vi.mocked(saveImageDraftIntent).mockReset();
  vi.mocked(clearImageDraftIntent).mockReset();

  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  document.body.innerHTML = '';
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('EventNewPage one-step create', () => {
  it('uses the blueprint background and fills online scene presets', () => {
    renderPage();

    expect(container.querySelector('[data-bg-variant="blueprint"]')).not.toBeNull();
    const gps = container.querySelector('#event-gps-radius') as HTMLInputElement;
    const capacity = container.querySelector('#event-max-runners') as HTMLInputElement;
    expect(gps.value).toBe('25');
    expect(capacity.value).toBe('50');

    clickElement(container.querySelector('[data-testid="scene-preset-sprint"]'));
    expect(gps.value).toBe('15');
    expect(capacity.value).toBe('50');

    clickElement(container.querySelector('[data-testid="scene-preset-mountain"]'));
    expect(gps.value).toBe('40');
    expect(capacity.value).toBe('30');
    expect(
      container.querySelector('[data-testid="scene-preset-mountain"]')?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(container.textContent).toContain('创建后直达高德选点页');
  });

  it('creates an ONLINE draft and goes straight to the AMap course page', async () => {
    vi.mocked(createAdminEvent).mockResolvedValue({
      ...CREATED_EVENT,
      id: 51,
      map_mode: 'ONLINE',
    } as AdminEventDetail);
    renderPage();

    setInputValue('#event-name', '在线选点赛');
    setInputValue('#event-admin-pin', '1234');
    await submitForm();

    expect(createAdminEvent).toHaveBeenCalledTimes(1);
    expect(createAdminEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        name: '在线选点赛',
        gps_radius_m: 25,
        max_runners: 50,
        admin_pin: '1234',
        map_mode: 'ONLINE',
        format_tag: 'STANDARD',
      }),
    );
    expect(uploadEventBaseImage).not.toHaveBeenCalled();
    expect(routePath()).toBe('/events/51/course');
  });

  it('submits the selected format_tag when creating an event', async () => {
    vi.mocked(createAdminEvent).mockResolvedValue({
      ...CREATED_EVENT,
      id: 52,
      map_mode: 'ONLINE',
    } as AdminEventDetail);
    renderPage();

    clickElement(container.querySelector('input[name="format-tag"][value="NIGHT"]'));
    setInputValue('#event-name', '夜战定向');
    setInputValue('#event-admin-pin', '1234');
    await submitForm();

    expect(createAdminEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: '夜战定向', format_tag: 'NIGHT' }),
    );
  });

  it('creates an IMAGE draft, uploads the staged local base map and opens the editor', async () => {
    renderPage();
    clickElement(container.querySelector('input[name="map-mode"][value="IMAGE"]'));
    clickElement(container.querySelector('input[name="event-render-mode"][value="FINISHED_MAP"]'));

    const file = new File(['picture-bytes'], 'finished-map.png', { type: 'image/png' });
    chooseFile(file);
    expect(container.textContent).toContain('finished-map.png');
    expect(container.textContent).toContain('已暂存');

    setInputValue('#event-name', '图片一步赛');
    setInputValue('#event-admin-pin', '1234');
    await submitForm();

    expect(createAdminEvent).toHaveBeenCalledTimes(1);
    expect(createAdminEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: '图片一步赛', map_mode: 'IMAGE' }),
    );
    expect(uploadEventBaseImage).toHaveBeenCalledTimes(1);
    const [eventId, uploadedFile, renderMode] = vi.mocked(uploadEventBaseImage).mock.calls[0];
    expect(eventId).toBe(42);
    expect((uploadedFile as File).name).toBe('finished-map.png');
    expect(renderMode).toBe('FINISHED_MAP');
    expect(importEventBaseImageFromLibrary).not.toHaveBeenCalled();
    expect(clearImageDraftIntent).toHaveBeenCalledWith(42);
    expect(routePath()).toBe('/events/42/course');
  });

  it('creates an IMAGE draft, binds the picked online library asset and opens the editor', async () => {
    vi.mocked(listMapLibraryAssets).mockResolvedValue([LIBRARY_ASSET]);
    renderPage();
    clickElement(container.querySelector('input[name="map-mode"][value="IMAGE"]'));

    clickElement(findButton('从线上底图库挑选'));
    await act(async () => {
      await flushMicrotasks();
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(listMapLibraryAssets).toHaveBeenCalledTimes(1);

    clickElement(findButton('选用此底图', document.body));
    expect(
      (container.querySelector('input[name="event-render-mode"][value="FINISHED_MAP"]') as HTMLInputElement)
        .checked,
    ).toBe(true);
    expect(container.textContent).toContain('校园成品底图');

    setInputValue('#event-name', '图片底图库赛');
    setInputValue('#event-admin-pin', '1234');
    await submitForm();

    expect(createAdminEvent).toHaveBeenCalledTimes(1);
    expect(importEventBaseImageFromLibrary).toHaveBeenCalledTimes(1);
    expect(importEventBaseImageFromLibrary).toHaveBeenCalledWith(42, 7);
    expect(uploadEventBaseImage).not.toHaveBeenCalled();
    expect(routePath()).toBe('/events/42/course');
  });

  it('keeps the created IMAGE draft when the base map upload fails and links to detail retry', async () => {
    vi.mocked(uploadEventBaseImage).mockRejectedValue(new Error('上传失败：磁盘已满'));
    renderPage();
    clickElement(container.querySelector('input[name="map-mode"][value="IMAGE"]'));
    chooseFile(new File(['picture-bytes'], 'broken.jpg', { type: 'image/jpeg' }));
    setInputValue('#event-name', '失败保留赛');
    setInputValue('#event-admin-pin', '1234');
    await submitForm();

    expect(createAdminEvent).toHaveBeenCalledTimes(1);
    expect(uploadEventBaseImage).toHaveBeenCalledTimes(1);
    expect(routePath()).toBeNull();
    expect(saveImageDraftIntent).toHaveBeenCalledWith(42, 'BASE_MAP');

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('失败保留赛');
    expect(alert?.textContent).toContain('42');
    expect(alert?.textContent).toContain('上传失败：磁盘已满');

    const submitButton = findButton('草稿已创建', container);
    expect(submitButton.disabled).toBe(true);
    await submitForm();
    expect(createAdminEvent).toHaveBeenCalledTimes(1);

    clickElement(findButton('前往赛事详情重试', container));
    expect(routePath()).toBe('/events/42');
  });

  it('falls back to the detail page when no base map is staged in IMAGE mode', async () => {
    vi.mocked(createAdminEvent).mockResolvedValue({
      ...CREATED_EVENT,
      id: 88,
    } as AdminEventDetail);
    renderPage();
    clickElement(container.querySelector('input[name="map-mode"][value="IMAGE"]'));
    setInputValue('#event-name', '未选底图赛');
    setInputValue('#event-admin-pin', '1234');
    await submitForm();

    expect(createAdminEvent).toHaveBeenCalledTimes(1);
    expect(uploadEventBaseImage).not.toHaveBeenCalled();
    expect(importEventBaseImageFromLibrary).not.toHaveBeenCalled();
    expect(saveImageDraftIntent).toHaveBeenCalledWith(88, 'BASE_MAP');
    expect(routePath()).toBe('/events/88');
  });
});
