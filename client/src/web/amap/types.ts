/**
 * Minimal structural typings for the AMap JSAPI 2.0 objects used by the Web
 * course editor.  The SDK ships no TypeScript declarations, so the editor only
 * declares the surface it actually touches instead of pulling in an extra
 * typings package.  Values come straight from the SDK and are runtime-checked
 * by the loader before use.
 */

export interface AmapLngLat {
  lng: number;
  lat: number;
}

export interface AmapClickEvent {
  lnglat: AmapLngLat;
}

export interface AmapOverlay {
  setMap(map: AmapMap | null): void;
}

export interface AmapMarker extends AmapOverlay {
  on(event: 'click' | 'dragend' | 'dragging', handler: () => void): void;
  getPosition(): AmapLngLat;
  setPosition(position: [number, number]): void;
}

export type AmapPolyline = AmapOverlay;

export type AmapCircle = AmapOverlay;

export type AmapTileLayer = object;

export interface AmapMap {
  on(event: 'click', handler: (event: AmapClickEvent) => void): void;
  on(event: 'zoomend', handler: () => void): void;
  off(event: 'click', handler: (event: AmapClickEvent) => void): void;
  off(event: 'zoomend', handler: () => void): void;
  add(overlays: AmapOverlay[]): void;
  remove(overlays: AmapOverlay[]): void;
  setLayers(layers: AmapTileLayer[]): void;
  setFitView(overlays?: AmapOverlay[], immediately?: boolean, avoid?: number[]): void;
  getZoom(): number;
  getCenter(): AmapLngLat;
  zoomIn(): void;
  zoomOut(): void;
  destroy(): void;
}

export interface AmapTileLayerConstructor {
  new (options?: Record<string, unknown>): AmapTileLayer;
  Satellite: new (options?: Record<string, unknown>) => AmapTileLayer;
}

/** The subset of `window.AMap` the course editor depends on. */
export interface AmapNamespace {
  Map: new (container: HTMLElement, options?: Record<string, unknown>) => AmapMap;
  Marker: new (options?: Record<string, unknown>) => AmapMarker;
  Polyline: new (options?: Record<string, unknown>) => AmapPolyline;
  Circle: new (options?: Record<string, unknown>) => AmapCircle;
  TileLayer: AmapTileLayerConstructor;
}
