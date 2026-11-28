import type { LoadedTile } from './tiles.types.ts';
import { tileLocalPosition, xyzFromWorldPosition } from './utils.ts';

/** Row-major blocked-cell grid (1 = blocked) covering the simulation domain. */
export interface GeometryMask {
  /** Scene-local center of the square domain. */
  centerX: number;
  centerZ: number;
  /** World units covered by each side of the domain. */
  span: number;
  /** Cells per side. */
  resolution: number;
  /** 1 = blocked, 0 = walkable; indexed as `z * resolution + x`. */
  blocked: Uint8Array;
}

export interface GeometryMaskRequest {
  tiles: Iterable<LoadedTile>;
  centerX: number;
  centerZ: number;
  span: number;
  resolution: number;
  /** Scene-local to world-space offset (the projected map origin). */
  worldOffsetX: number;
  worldOffsetZ: number;
  zoom: number;
  fallbackZoom: number;
}

/** Rasterizes the blocked cells of the active tiles into a square simulation-domain mask. */
export function buildGeometryMask(request: GeometryMaskRequest): GeometryMask {
  const { tiles, centerX, centerZ, span, resolution, worldOffsetX, worldOffsetZ, zoom, fallbackZoom } = request;
  const cellSize = span / resolution;
  const originX = centerX - span / 2;
  const originZ = centerZ - span / 2;
  const byKey = new Map<string, LoadedTile>();
  for (const tile of tiles) byKey.set(tile.key, tile);
  const blocked = new Uint8Array(resolution * resolution);
  for (let z = 0; z < resolution; z += 1) {
    for (let x = 0; x < resolution; x += 1) {
      const worldX = originX + (x + 0.5) * cellSize + worldOffsetX;
      const worldZ = originZ + (z + 0.5) * cellSize + worldOffsetZ;
      const cell = sampleMask(byKey, worldX, worldZ, zoom) ?? sampleMask(byKey, worldX, worldZ, fallbackZoom);
      blocked[z * resolution + x] = cell ?? 0;
    }
  }
  return { centerX, centerZ, span, resolution, blocked };
}

function sampleMask(tiles: Map<string, LoadedTile>, x: number, z: number, zoom: number): number | null {
  const coordinate = xyzFromWorldPosition(x, z, zoom);
  const tile = tiles.get(`${zoom}/${coordinate.x}/${coordinate.y}`);
  if (!tile) return null;
  const local = tileLocalPosition(x, z, tile);
  const resolution = tile.data.walkability.resolution;
  const cellX = Math.max(0, Math.min(resolution - 1, Math.floor(local.x * resolution)));
  const cellZ = Math.max(0, Math.min(resolution - 1, Math.floor(local.z * resolution)));
  const index = cellZ * resolution + cellX;
  return tile.data.walkability.blocked[index >>> 3] & (1 << (index & 7)) ? 1 : 0;
}
