import { describe, expect, it } from 'vitest';

import { getLoadedAmap, loadAmap, resolveAmapConfig } from './loader';

describe('resolveAmapConfig', () => {
  it('prefers explicit options and trims values', () => {
    expect(
      resolveAmapConfig(
        { key: ' web-key ', securityJsCode: ' secret ', plugins: ['AMap.Scale'] },
        { VITE_AMAP_JS_KEY: 'env-key', VITE_AMAP_SECURITY_CODE: 'env-secret' },
      ),
    ).toEqual({
      key: 'web-key',
      securityJsCode: 'secret',
      version: '2.0',
      plugins: ['AMap.Scale'],
    });
  });

  it('falls back to Vite env values', () => {
    expect(
      resolveAmapConfig({}, { VITE_AMAP_JS_KEY: 'env-key', VITE_AMAP_SECURITY_CODE: 'env-secret' }),
    ).toEqual({
      key: 'env-key',
      securityJsCode: 'env-secret',
      version: '2.0',
      plugins: [],
    });
  });
});

describe('loadAmap', () => {
  it('rejects a missing Web JS key without touching the SDK', async () => {
    await expect(loadAmap({ key: '' })).rejects.toMatchObject({
      name: 'AmapConfigError',
      code: 'AMAP_KEY_MISSING',
    });
  });

  it('reports no preloaded SDK outside the browser', () => {
    expect(getLoadedAmap()).toBeNull();
  });
});
