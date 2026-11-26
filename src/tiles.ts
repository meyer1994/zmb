import earcut from 'earcut';
import { VectorTile } from '@mapbox/vector-tile';
import type { VectorTileFeature, VectorTileLayer } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';

export interface TileCoordinate { x: number; y: number; z: number }
export interface FloorGeometryData { vertices: Float32Array; indices: Uint32Array }
export interface DecodedTileData {
  buildings: Float32Array;
  grass: FloorGeometryData;
  water: FloorGeometryData;
}

const EARTH_CIRCUMFERENCE = 40075016.68557849;
const WORLD_SCALE = 0.05;
const BUILDING_HEIGHT_EXAGGERATION = 3;
const FALLBACK_EXTENT = 4096;
const GRASS_LANDUSE_CLASSES = new Set(['pitch', 'playground']);

interface TilePoint { x: number; y: number }
interface PolygonRings { outer: TilePoint[]; holes: TilePoint[][] }
interface FloorAccumulator { vertices: number[]; indices: number[] }

function signedArea(ring: TilePoint[]): number {
  let area = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    area += ring[j].x * ring[i].y - ring[i].x * ring[j].y;
  }
  return area / 2;
}

function splitPolygonRings(rings: TilePoint[][]): PolygonRings[] {
  const polygons: PolygonRings[] = [];
  let current: PolygonRings | null = null;
  for (const ring of rings) {
    if (!ring || ring.length < 3) continue;
    // OpenMapTiles vector-tile exteriors have positive area in tile coordinates;
    // interior rings follow their exterior and have negative area.
    if (signedArea(ring) > 0 || !current) {
      current = { outer: ring, holes: [] };
      polygons.push(current);
    } else {
      current.holes.push(ring);
    }
  }
  return polygons;
}

function withoutClosingPoint(ring: TilePoint[]): TilePoint[] {
  if (ring.length > 1 && ring[0].x === ring[ring.length - 1].x && ring[0].y === ring[ring.length - 1].y) {
    return ring.slice(0, -1);
  }
  return ring;
}

function addPolygon(accumulator: FloorAccumulator, rings: TilePoint[][], extent: number, tileSpan: number): void {
  for (const polygon of splitPolygonRings(rings)) {
    const flattened: number[] = [];
    const holes: number[] = [];
    const appendRing = (source: TilePoint[], isHole: boolean): void => {
      const ring = withoutClosingPoint(source);
      if (ring.length < 3) return;
      if (isHole) holes.push(flattened.length / 2);
      for (const point of ring) flattened.push((point.x / extent) * tileSpan, (point.y / extent) * tileSpan);
    };
    appendRing(polygon.outer, false);
    for (const hole of polygon.holes) appendRing(hole, true);
    const localIndices = earcut(flattened, holes, 2);
    if (!localIndices.length) continue;
    const vertexOffset = accumulator.vertices.length / 2;
    accumulator.vertices.push(...flattened);
    for (const index of localIndices) accumulator.indices.push(vertexOffset + index);
  }
}

function addPolygonLayer(
  layer: VectorTileLayer | undefined,
  accumulator: FloorAccumulator,
  extent: number,
  tileSpan: number,
  include: (feature: VectorTileFeature) => boolean = () => true,
): void {
  if (!layer) return;
  for (let i = 0; i < layer.length; i += 1) {
    const feature = layer.feature(i);
    if (feature.type !== 3 || !include(feature)) continue;
    addPolygon(accumulator, feature.loadGeometry(), layer.extent || extent, tileSpan);
  }
}

function floorData(accumulator: FloorAccumulator): FloorGeometryData {
  return { vertices: new Float32Array(accumulator.vertices), indices: new Uint32Array(accumulator.indices) };
}

/** Fetches vector tiles and extracts building boxes plus flat water/grass polygons. */
export class TilePipeline {
  private template = '';

  configure(template: string): void {
    this.template = template;
  }

  async download(tile: TileCoordinate): Promise<ArrayBuffer> {
    if (!this.template) throw new Error('Tile source is not configured');
    const count = 2 ** tile.z;
    const x = ((tile.x % count) + count) % count;
    const url = this.template.replace('{z}', String(tile.z)).replace('{x}', String(x)).replace('{y}', String(tile.y));
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Tile request failed (${response.status})`);
    return response.arrayBuffer();
  }

  decode(bytes: ArrayBuffer, tile: TileCoordinate): DecodedTileData {
    const vectorTile = new VectorTile(new PbfReader(new Uint8Array(bytes)));
    const tileCount = 2 ** tile.z;
    const tileSpan = (EARTH_CIRCUMFERENCE / tileCount) * WORLD_SCALE;
    const normalizedTileY = (tile.y + 0.5) / tileCount;
    const latitude = Math.atan(Math.sinh(Math.PI * (1 - 2 * normalizedTileY)));
    const metersToWorldScale = WORLD_SCALE / Math.cos(latitude);
    const buildingsLayer = vectorTile.layers.building;
    const buildingExtent = buildingsLayer?.extent || FALLBACK_EXTENT;
    const buildings: number[] = [];

    if (buildingsLayer) {
      for (let i = 0; i < buildingsLayer.length; i += 1) {
        const feature = buildingsLayer.feature(i);
        if (feature.type !== 3) continue;
        const properties = feature.properties ?? {};
        // Liberty excludes relation outlines, which otherwise overlap their building parts.
        if (Object.hasOwn(properties, 'hide_3d')) continue;
        const rings = feature.loadGeometry();
        if (!rings.length) continue;

        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const ring of rings) {
          for (const point of ring) {
            minX = Math.min(minX, point.x);
            maxX = Math.max(maxX, point.x);
            minY = Math.min(minY, point.y);
            maxY = Math.max(maxY, point.y);
          }
        }
        if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) continue;

        const rawHeight = Number(properties.render_height ?? properties.height ?? 10);
        const rawBase = Number(properties.render_min_height ?? properties.min_height ?? 0);
        const heightMeters = Number.isFinite(rawHeight) && rawHeight > 0 ? rawHeight : 10;
        const baseMeters = Number.isFinite(rawBase) && rawBase > 0 ? rawBase : 0;
        const height = Math.max(0.15, Math.min(300, heightMeters - baseMeters) * metersToWorldScale * BUILDING_HEIGHT_EXAGGERATION);
        const base = Math.max(0, Math.min(300, baseMeters) * metersToWorldScale * BUILDING_HEIGHT_EXAGGERATION);
        const x0 = (minX / buildingExtent) * tileSpan;
        const x1 = (maxX / buildingExtent) * tileSpan;
        const z0 = (minY / buildingExtent) * tileSpan;
        const z1 = (maxY / buildingExtent) * tileSpan;
        buildings.push((x0 + x1) / 2, (z0 + z1) / 2, Math.max(0.08, x1 - x0), Math.max(0.08, z1 - z0), base, height);
      }
    }

    const grass: FloorAccumulator = { vertices: [], indices: [] };
    const water: FloorAccumulator = { vertices: [], indices: [] };
    addPolygonLayer(vectorTile.layers.water, water, FALLBACK_EXTENT, tileSpan);
    addPolygonLayer(vectorTile.layers.landcover, grass, FALLBACK_EXTENT, tileSpan, (feature) => feature.properties.class === 'grass');
    addPolygonLayer(vectorTile.layers.landuse, grass, FALLBACK_EXTENT, tileSpan, (feature) => GRASS_LANDUSE_CLASSES.has(String(feature.properties.class)));

    return {
      buildings: new Float32Array(buildings),
      grass: floorData(grass),
      water: floorData(water),
    };
  }
}

export const tiles = new TilePipeline();
