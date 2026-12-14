import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const loadMock = vi.fn();
const resetMock = vi.fn();

vi.mock('@amap/amap-jsapi-loader', () => ({
  load: (options: unknown) => loadMock(options),
  reset: () => resetMock(),
}));

async function freshLoader() {
  vi.resetModules();
  return import('./loader');
}

beforeEach(() => {
  loadMock.mockReset();
  resetMock.mockReset();
  vi.stubGlobal('window', {});
  vi.stubGlobal('document', { querySelectorAll: () => [] });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resolveAmapConfig', () => {
  it('prefers explicit options and trims values', async () => {
    const mod = await freshLoader();
    expect(
      mod.resolveAmapConfig(
        { key: ' web-key ', securityJsCode: ' secret ', serviceHost: ' proxy.example.com ' },
        { VITE_AMAP_JS_KEY: 'env-key', VITE_AMAP_SECURITY_CODE: 'env-secret' },
        true,
      ),
    ).toEqual({
      key: 'web-key',
      securityJsCode: 'secret',
      serviceHost: 'proxy.example.com',
      version: '2.0',
      plugins: [],
    });
  });

  it('reads the security code in development only', async () => {
    const mod = await freshLoader();
    const env = { VITE_AMAP_JS_KEY: 'env-key', VITE_AMAP_SECURITY_CODE: 'env-secret' };

    expect(mod.resolveAmapConfig({}, env, true)).toMatchObject({
      key: 'env-key',
      securityJsCode: 'env-secret',
    });
    expect(mod.resolveAmapConfig({}, env, false)).toMatchObject({
      key: 'env-key',
      securityJsCode: '',
    });
  });

  it('accepts a production proxy host without a security code', async () => {
    const mod = await freshLoader();
    expect(
      mod.resolveAmapConfig({ serviceHost: 'proxy.example.com' }, {}, false),
    ).toMatchObject({ securityJsCode: '', serviceHost: 'proxy.example.com' });
  });
});

describe('loadAmap', () => {
  it('rejects a missing Web JS key without touching the SDK', async () => {
    const mod = await freshLoader();
    await expect(mod.loadAmap({ key: '' })).rejects.toMatchObject({
      name: 'AmapConfigError',
      code: 'AMAP_KEY_MISSING',
    });
    expect(loadMock).not.toHaveBeenCalled();
  });

  it('merges concurrent callers into one SDK request', async () => {
    let resolveLoad: (sdk: unknown) => void = () => {};
    loadMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const mod = await freshLoader();

    const first = mod.loadAmap({ key: 'k' });
    const second = mod.loadAmap({ key: 'k' });
    await vi.waitFor(() => expect(loadMock).toHaveBeenCalledTimes(1));

    resolveLoad({ Map: 'sdk' });
    await expect(first).resolves.toEqual({ Map: 'sdk' });
    await expect(second).resolves.toEqual({ Map: 'sdk' });
  });

  it('resets the locked loader after a failure and succeeds on retry', async () => {
    loadMock.mockRejectedValueOnce(new Error('network down'));
    const mod = await freshLoader();

    await expect(mod.loadAmap({ key: 'k' })).rejects.toMatchObject({
      name: 'AmapConfigError',
      code: 'AMAP_LOAD_FAILED',
    });
    expect(resetMock).toHaveBeenCalledTimes(1);

    loadMock.mockResolvedValueOnce({ Map: 'retry-sdk' });
    await expect(mod.loadAmap({ key: 'k' })).resolves.toEqual({ Map: 'retry-sdk' });
    expect(loadMock).toHaveBeenCalledTimes(2);
  });

  it('reports no preloaded SDK outside the browser', async () => {
    vi.unstubAllGlobals();
    const mod = await freshLoader();
    expect(mod.getLoadedAmap()).toBeNull();
  });
});
