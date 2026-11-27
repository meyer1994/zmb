import type { TileCoordinate } from './utils.ts';

export type { TileCoordinate } from './utils.ts';

/** Polygon rings and contours in tile-local world-space coordinates. */
export interface FloorGeometryData {
  polygons: Float32Array[][];
}

/** Indexed triangle geometry in tile-local world-space coordinates. */
export interface MeshGeometryData {
  positions: Float32Array;
  indices: Uint32Array;
}

/** Building mesh data plus per-building attributes and ranges used for styling and hover. */
export interface BuildingGeometryData extends MeshGeometryData {
  normals: Float32Array;
  heights: Float32Array;
  bounds: { center: [number, number, number]; radius: number };
  vertexRanges: Uint32Array;
  faceRanges: Uint32Array;
  footprints: Float32Array[][];
}

/** Bit-packed blocked-cell mask used by the movement simulation. */
export interface WalkabilityMask {
  resolution: number;
  blocked: Uint8Array;
}

/** Render-ready vector data produced by the tile decode worker. */
export interface DecodedTileData {
  buildings: BuildingGeometryData;
  walkability: WalkabilityMask;
  bridges: FloorGeometryData;
  streets: FloorGeometryData;
  paths: FloorGeometryData;
  grass: FloorGeometryData;
  parks: FloorGeometryData;
  water: FloorGeometryData;
}

/** A decoded tile with its canonical XYZ key. */
export interface LoadedTile extends TileCoordinate {
  key: string;
  data: DecodedTileData;
}

/** Request payload sent from the tile coordinator to its decode worker. */
export interface TileDecodeRequest {
  id: number;
  tile: TileCoordinate;
  bytes: ArrayBuffer;
}

/** Discriminated response payload returned by the decode worker. */
export type TileDecodeResponse =
  | { id: number; data: DecodedTileData }
  | { id: number; error: string };

export interface TilesEvents {
  'tile:ready': (tile: LoadedTile) => void;
}
