import type {
  AmapLngLat,
  AmapNamespace,
  AmapPlaceSearch,
  AmapPlaceSearchConstructor,
  AmapPlaceSearchResult,
  AmapPoi,
} from './types';

const PLACE_SEARCH_PLUGIN = 'AMap.PlaceSearch';

export interface PlaceSearchOutcome {
  pois: AmapPoi[];
  /** Set when the query is empty or the plugin/service failed. */
  error?: string;
  /** True when the service answered but no usable candidate was returned. */
  empty?: boolean;
}

/** Loads the AMap PlaceSearch plugin on first use and reuses an existing one. */
export function loadPlaceSearch(sdk: AmapNamespace): Promise<AmapPlaceSearchConstructor> {
  if (sdk.PlaceSearch) return Promise.resolve(sdk.PlaceSearch);
  if (typeof sdk.plugin !== 'function') {
    return Promise.reject(new Error('当前地图 SDK 不支持按需加载地点搜索插件。'));
  }
  const loadPlugin = sdk.plugin.bind(sdk);
  return new Promise((resolve, reject) => {
    try {
      loadPlugin([PLACE_SEARCH_PLUGIN], () => {
        if (sdk.PlaceSearch) resolve(sdk.PlaceSearch);
        else reject(new Error('高德地点搜索插件加载失败。'));
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function isLocatedPoi(poi: AmapPoi | null | undefined): poi is AmapPoi & { location: AmapLngLat } {
  const location = poi?.location;
  return Boolean(
    location && Number.isFinite(location.lng) && Number.isFinite(location.lat),
  );
}

export function parsePlaceSearchResult(
  status: string,
  result: AmapPlaceSearchResult | string,
): PlaceSearchOutcome {
  if (status === 'no_data') return { pois: [], empty: true };
  if (status !== 'complete' || typeof result === 'string' || !result) {
    return { pois: [], error: '地点搜索失败，请稍后重试或更换关键词。' };
  }
  const pois = (result.poiList?.pois ?? []).filter(isLocatedPoi);
  if (pois.length === 0) return { pois: [], empty: true };
  return { pois };
}

/**
 * Searches places by keyword without touching the route model or the map.
 * The caller decides how to present candidates and move the viewport.
 */
export async function searchPlaces(
  sdk: AmapNamespace,
  keyword: string,
): Promise<PlaceSearchOutcome> {
  const trimmed = keyword.trim();
  if (!trimmed) return { pois: [], error: '请输入要搜索的地点关键词。' };
  let PlaceSearch: AmapPlaceSearchConstructor;
  try {
    PlaceSearch = await loadPlaceSearch(sdk);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { pois: [], error: `地点搜索不可用：${detail || '请稍后重试。'}` };
  }
  let search: AmapPlaceSearch;
  try {
    search = new PlaceSearch({ pageSize: 10, extensions: 'base' });
  } catch {
    return { pois: [], error: '地点搜索初始化失败，请稍后重试。' };
  }
  return new Promise((resolve) => {
    try {
      search.search(trimmed, (status, result) => {
        resolve(parsePlaceSearchResult(status, result));
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      resolve({ pois: [], error: `地点搜索失败：${detail || '请稍后重试。'}` });
    }
  });
}
