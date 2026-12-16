import { describe, expect, it, vi } from 'vitest';

import { loadPlaceSearch, parsePlaceSearchResult, searchPlaces } from './search';
import type { AmapNamespace, AmapPlaceSearchConstructor } from './types';

function asSdk(partial: Partial<AmapNamespace>): AmapNamespace {
  return partial as unknown as AmapNamespace;
}

function fakePlaceSearchConstructor(
  impl: (
    options: Record<string, unknown> | undefined,
    keyword: string,
    callback: (status: string, result: unknown) => void,
  ) => void,
) {
  const calls: Array<{ options?: Record<string, unknown>; keyword?: string }> = [];
  const ctor = class {
    constructor(options?: Record<string, unknown>) {
      calls.push({ options });
    }
    search(keyword: string, callback: (status: string, result: unknown) => void): void {
      calls[calls.length - 1].keyword = keyword;
      impl(calls[calls.length - 1].options, keyword, callback);
    }
  } as unknown as AmapPlaceSearchConstructor;
  return { ctor, calls };
}

describe('loadPlaceSearch', () => {
  it('reuses an already loaded PlaceSearch plugin without triggering plugin load', async () => {
    const plugin = vi.fn();
    const { ctor } = fakePlaceSearchConstructor(() => undefined);
    const sdk = asSdk({ PlaceSearch: ctor, plugin });

    await expect(loadPlaceSearch(sdk)).resolves.toBe(ctor);
    expect(plugin).not.toHaveBeenCalled();
  });

  it('loads AMap.PlaceSearch on demand', async () => {
    const { ctor } = fakePlaceSearchConstructor(() => undefined);
    const sdk = asSdk({}) as AmapNamespace & { PlaceSearch?: AmapPlaceSearchConstructor };
    const plugin = vi.fn((names: string[], callback: () => void) => {
      expect(names).toEqual(['AMap.PlaceSearch']);
      sdk.PlaceSearch = ctor;
      callback();
    });
    sdk.plugin = plugin;

    await expect(loadPlaceSearch(sdk)).resolves.toBe(ctor);
    expect(plugin).toHaveBeenCalledTimes(1);
  });

  it('reports an explicit error when the SDK cannot load plugins', async () => {
    await expect(loadPlaceSearch(asSdk({}))).rejects.toThrow('不支持按需加载');
  });
});

describe('parsePlaceSearchResult', () => {
  it('keeps only candidates with valid coordinates', () => {
    const outcome = parsePlaceSearchResult('complete', {
      poiList: {
        pois: [
          { id: '1', name: '图书馆', address: '东门', location: { lng: 116.4, lat: 39.9 } },
          { id: '2', name: '无坐标地点', location: null },
          { id: '3', name: '异常坐标', location: { lng: Number.NaN, lat: 39.9 } },
        ],
      },
    });
    expect(outcome.error).toBeUndefined();
    expect(outcome.pois).toHaveLength(1);
    expect(outcome.pois[0]).toMatchObject({ name: '图书馆', location: { lng: 116.4, lat: 39.9 } });
  });

  it('distinguishes no result from service failures', () => {
    expect(parsePlaceSearchResult('no_data', '')).toMatchObject({ pois: [], empty: true });
    expect(parsePlaceSearchResult('complete', { poiList: { pois: [] } })).toMatchObject({
      pois: [],
      empty: true,
    });
    const failure = parsePlaceSearchResult('error', 'INVALID_USER_SCODE');
    expect(failure.error).toContain('地点搜索失败');
    expect(failure.pois).toEqual([]);
  });
});

describe('searchPlaces', () => {
  it('rejects an empty keyword without loading the plugin', async () => {
    const plugin = vi.fn();
    const outcome = await searchPlaces(asSdk({ plugin }), '   ');
    expect(outcome.error).toContain('请输入');
    expect(plugin).not.toHaveBeenCalled();
  });

  it('runs the plugin search with a trimmed keyword and resolves candidates', async () => {
    const { ctor, calls } = fakePlaceSearchConstructor((_options, keyword, callback) => {
      expect(keyword).toBe('清华东门');
      callback('complete', {
        poiList: {
          pois: [
            { id: 'a', name: '清华东门', address: '成府路', location: { lng: 116.33, lat: 39.99 } },
          ],
        },
      });
    });
    const outcome = await searchPlaces(asSdk({ PlaceSearch: ctor }), '  清华东门 ');
    expect(calls[0].keyword).toBe('清华东门');
    expect(calls[0].options).toMatchObject({ pageSize: 10 });
    expect(outcome.pois).toHaveLength(1);
    expect(outcome.empty).toBeUndefined();
  });

  it('returns a friendly error when the plugin cannot be loaded', async () => {
    const outcome = await searchPlaces(asSdk({}), '图书馆');
    expect(outcome.pois).toEqual([]);
    expect(outcome.error).toContain('地点搜索不可用');
  });
});
