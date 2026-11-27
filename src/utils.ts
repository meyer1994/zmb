export const EARTH_CIRCUMFERENCE = 40075016.68557849;
export const WORLD_SCALE = 0.05;
export const WORLD_SIZE = EARTH_CIRCUMFERENCE * WORLD_SCALE;
export const MAX_MERCATOR_LATITUDE = 85.0511287798;

export interface TileCoordinate { x: number; y: number; z: number }
export interface TileZoomRange { minZoom: number; maxZoom: number }
export interface MapOrigin { lng: number; lat: number }
export interface WorldPosition { x: number; z: number }

export const DEFAULT_TILE_ZOOM_RANGE: TileZoomRange = { minZoom: 13, maxZoom: 14 };

/** Project geographic coordinates into scaled Spherical Mercator game-space. */
export function worldPositionFromLngLat(lng: number, lat: number): WorldPosition {
  const latitude = Math.max(-MAX_MERCATOR_LATITUDE, Math.min(MAX_MERCATOR_LATITUDE, lat));
  const radians = (latitude * Math.PI) / 180;
  return {
    x: ((lng + 180) / 360) * WORLD_SIZE,
    z: ((1 - Math.asinh(Math.tan(radians)) / Math.PI) / 2) * WORLD_SIZE,
  };
}

/** Convert a projected game-space position back to wrapped longitude and latitude. */
export function lngLatFromWorldPosition(x: number, z: number): MapOrigin {
  const worldZ = Math.max(0, Math.min(1, z / WORLD_SIZE));
  const lng = ((x / WORLD_SIZE * 360) % 360 + 360) % 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * worldZ))) * 180) / Math.PI;
  return { lng, lat };
}

export function worldPositionFromLocal(localX: number, localZ: number, origin: MapOrigin): WorldPosition {
  const projectedOrigin = worldPositionFromLngLat(origin.lng, origin.lat);
  return { x: projectedOrigin.x + localX, z: projectedOrigin.z + localZ };
}

export function localPositionFromWorld(x: number, z: number, origin: MapOrigin): WorldPosition {
  const projectedOrigin = worldPositionFromLngLat(origin.lng, origin.lat);
  return { x: x - projectedOrigin.x, z: z - projectedOrigin.z };
}

export function lngLatFromLocalPosition(localX: number, localZ: number, origin: MapOrigin): MapOrigin {
  const position = worldPositionFromLocal(localX, localZ, origin);
  return lngLatFromWorldPosition(position.x, position.z);
}

export function tileSpan(zoom: number): number {
  return WORLD_SIZE / (2 ** Math.max(0, Math.floor(zoom)));
}

export function tileZoomFromDistance(distance: number, fov: number, range: TileZoomRange = DEFAULT_TILE_ZOOM_RANGE): number {
  const minZoom = Math.max(0, Math.floor(range.minZoom));
  const maxZoom = Math.max(minZoom, Math.floor(range.maxZoom));
  const visibleSpan = 2 * distance * Math.tan((fov * Math.PI) / 360);
  let zoom = maxZoom;
  while (zoom > minZoom && visibleSpan > tileSpan(zoom) * 2.8) zoom -= 1;
  while (zoom < maxZoom && visibleSpan < tileSpan(zoom + 1) * 1.15) zoom += 1;
  return zoom;
}

export function xyzFromWorldPosition(x: number, z: number, zoom: number): TileCoordinate {
  const tileZoom = Math.max(0, Math.floor(zoom));
  const count = 2 ** tileZoom;
  return {
    x: Math.floor((x / WORLD_SIZE) * count),
    y: Math.max(0, Math.min(count - 1, Math.floor((z / WORLD_SIZE) * count))),
    z: tileZoom,
  };
}

export function xyzFromLocalPosition(localX: number, localZ: number, origin: MapOrigin, zoom: number): TileCoordinate {
  const position = worldPositionFromLocal(localX, localZ, origin);
  return xyzFromWorldPosition(position.x, position.z, zoom);
}

export function tileLocalPosition(x: number, z: number, tile: TileCoordinate): { x: number; z: number } {
  const count = 2 ** tile.z;
  return {
    x: (x / WORLD_SIZE) * count - tile.x,
    z: (z / WORLD_SIZE) * count - tile.y,
  };
}

/** Position a tile-local geometry group relative to the geographic map origin. */
export function tilePosition(tile: TileCoordinate, origin: MapOrigin): WorldPosition {
  const count = 2 ** tile.z;
  const projectedOrigin = worldPositionFromLngLat(origin.lng, origin.lat);
  return {
    x: (tile.x / count) * WORLD_SIZE - projectedOrigin.x,
    z: (tile.y / count) * WORLD_SIZE - projectedOrigin.z,
  };
}
