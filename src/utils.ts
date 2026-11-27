import type { CameraController, CameraPosition } from './camera.ts';

export const EARTH_CIRCUMFERENCE = 40075016.68557849;
export const WORLD_SCALE = 0.05;
export const WORLD_SIZE = EARTH_CIRCUMFERENCE * WORLD_SCALE;
export const MAX_MERCATOR_LATITUDE = 85.0511287798;

export interface TileCoordinate { x: number; y: number; z: number }
export interface TileZoomRange { minZoom: number; maxZoom: number }

export const DEFAULT_TILE_ZOOM_RANGE: TileZoomRange = { minZoom: 13, maxZoom: 14 };

export function cameraPositionFromLngLat(
  lng: number,
  lat: number,
  distance: number,
): CameraPosition {
  const latitude = Math.max(-MAX_MERCATOR_LATITUDE, Math.min(MAX_MERCATOR_LATITUDE, lat));
  const radians = (latitude * Math.PI) / 180;
  const worldX = (lng + 180) / 360;
  const worldZ = (1 - Math.asinh(Math.tan(radians)) / Math.PI) / 2;
  return { x: worldX * WORLD_SIZE, y: distance, z: worldZ * WORLD_SIZE };
}

export function lngLatFromCamera(camera: CameraController): { lng: number; lat: number } {
  const worldX = camera.desiredPosition.x / WORLD_SIZE;
  const worldZ = Math.max(0, Math.min(1, camera.desiredPosition.z / WORLD_SIZE));
  const lng = ((worldX * 360) % 360 + 360) % 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * worldZ))) * 180) / Math.PI;
  return { lng, lat };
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

export function xyzFromGamePosition(x: number, z: number, zoom: number): TileCoordinate {
  const tileZoom = Math.max(0, Math.floor(zoom));
  const count = 2 ** tileZoom;
  const normalizedY = z / WORLD_SIZE;
  return {
    x: Math.floor((x / WORLD_SIZE) * count),
    y: Math.max(0, Math.min(count - 1, Math.floor(normalizedY * count))),
    z: tileZoom,
  };
}

export function tileLocalPosition(x: number, z: number, tile: TileCoordinate): { x: number; z: number } {
  const count = 2 ** tile.z;
  return {
    x: (x / WORLD_SIZE) * count - tile.x,
    z: (z / WORLD_SIZE) * count - tile.y,
  };
}

export function xyzFromCamera(camera: CameraController, range: TileZoomRange = DEFAULT_TILE_ZOOM_RANGE): TileCoordinate {
  const { x, y, z } = camera.desiredPosition;
  return xyzFromGamePosition(x, z, tileZoomFromDistance(y, camera.camera.fov, range));
}

export function tilePosition(tile: TileCoordinate, cameraPosition: Readonly<CameraPosition>): { x: number; y: number; z: number } {
  const count = 2 ** tile.z;
  return {
    x: (tile.x / count) * WORLD_SIZE - cameraPosition.x,
    y: 0,
    z: (tile.y / count) * WORLD_SIZE - cameraPosition.z,
  };
}
