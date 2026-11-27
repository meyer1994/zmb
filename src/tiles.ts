import earcut, { flatten as flattenRings } from 'earcut';
import { LRUCache } from 'lru-cache';
import { TypedEmitter } from 'tiny-typed-emitter';
import simplify from 'simplify-js';
import { VectorTile } from '@mapbox/vector-tile';
import type { VectorTileFeature, VectorTileLayer } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';

export interface TileCoordinate { x: number; y: number; z: number }
export interface FloorGeometryData { polygons: Float32Array[][] }
export interface MeshGeometryData { positions: Float32Array; colors: Float32Array; indices: Uint32Array }
export interface BuildingGeometryData extends MeshGeometryData {
  normals: Float32Array;
  bounds: { center: [number, number, number]; radius: number };
  vertexRanges: Uint32Array;
  faceRanges: Uint32Array;
  footprints: Float32Array[][];
}
export interface WalkabilityMask { resolution: number; blocked: Uint8Array }
export interface DecodedTileData {
  buildings: BuildingGeometryData;
  floorImage: ImageBitmap;
  walkability: WalkabilityMask;
  bridges: FloorGeometryData;
  streets: FloorGeometryData;
  paths: FloorGeometryData;
  grass: FloorGeometryData;
  parks: FloorGeometryData;
  water: FloorGeometryData;
}
export interface LoadedTile extends TileCoordinate { key: string; data: DecodedTileData }
export interface TilesEvents { 'tile:ready': (tile: LoadedTile) => void }
interface TileDecodeResponse { id: number; data?: DecodedTileData; error?: string }

const EARTH_CIRCUMFERENCE = 40075016.68557849;
const WORLD_SCALE = 0.05;
const BUILDING_HEIGHT_EXAGGERATION = 3;
const GEOMETRY_SIMPLIFY_TOLERANCE = 3;
const FALLBACK_EXTENT = 4096;
const GRASS_LANDUSE_CLASSES = new Set(['pitch', 'playground']);
const PARK_BOUNDARY_CLASSES = new Set(['conservation', 'sustainable', 'national_park', 'nature_reserve', 'protected_area']);

interface TilePoint { x: number; y: number }
interface PolygonRings { outer: TilePoint[]; holes: TilePoint[][] }
interface FloorAccumulator { polygons: number[][][] }
interface BuildingAccumulator { positions: number[]; colors: number[]; indices: number[] }
interface TileDecodeContext { tileCount: number; tileSpan: number; latitude: number; metersToWorldScale: number }
interface TransportationSurfaces { bridges: FloorGeometryData; streets: FloorGeometryData; paths: FloorGeometryData }
type Point3 = [number, number, number];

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
  const openRing = ring.length > 1 && ring[0].x === ring[ring.length - 1].x && ring[0].y === ring[ring.length - 1].y
    ? ring.slice(0, -1)
    : ring;
  if (openRing.length <= 3) return openRing;

  const simplified = simplify([...openRing, openRing[0]], GEOMETRY_SIMPLIFY_TOLERANCE, true);
  const simplifiedRing = simplified.slice(0, -1);
  if (simplifiedRing.length < 3 || Math.sign(signedArea(simplifiedRing)) !== Math.sign(signedArea(openRing))) return openRing;
  return simplifiedRing;
}

function addPolygon(accumulator: FloorAccumulator, rings: TilePoint[][], extent: number, tileSpan: number): void {
  for (const polygon of splitPolygonRings(rings)) {
    const polygonRings: number[][] = [];
    for (const sourceRing of [polygon.outer, ...polygon.holes]) {
      const ring = withoutClosingPoint(sourceRing);
      if (ring.length < 3) continue;
      const points: number[] = [];
      for (const point of ring) points.push((point.x / extent) * tileSpan, (point.y / extent) * tileSpan);
      polygonRings.push(points);
    }
    if (polygonRings.length) accumulator.polygons.push(polygonRings);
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
  return { polygons: accumulator.polygons.map((polygon) => polygon.map((ring) => new Float32Array(ring))) };
}

const WALKABILITY_RESOLUTION = 256;
const FLOOR_BASE_COLOR = '#aeb99a';
const FLOOR_COLORS = {
  grass: '#668c52',
  parks: '#87a968',
  water: '#5791ad',
  streets: '#777b78',
  paths: '#c5b58f',
  bridges: '#66696b',
} as const;

function pointInRing(x: number, y: number, ring: Float32Array): boolean {
  let inside = false;
  const count = ring.length / 2;
  for (let i = 0, j = count - 1; i < count; j = i, i += 1) {
    const xi = ring[i * 2];
    const yi = ring[i * 2 + 1];
    const xj = ring[j * 2];
    const yj = ring[j * 2 + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function makeWalkabilityMask(polygons: Float32Array[][], tileSpan: number): WalkabilityMask {
  const resolution = WALKABILITY_RESOLUTION;
  const cellSize = tileSpan / resolution;
  const blocked = new Uint8Array(Math.ceil((resolution * resolution) / 8));
  const markBlocked = (x: number, y: number): void => {
    if (x < 0 || y < 0 || x >= resolution || y >= resolution) return;
    const index = y * resolution + x;
    blocked[index >>> 3] |= 1 << (index & 7);
  };

  for (const rings of polygons) {
    const outer = rings[0];
    if (!outer || outer.length < 6) continue;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i + 1 < outer.length; i += 2) {
      minX = Math.min(minX, outer[i]);
      maxX = Math.max(maxX, outer[i]);
      minY = Math.min(minY, outer[i + 1]);
      maxY = Math.max(maxY, outer[i + 1]);
    }
    const minCellX = Math.max(0, Math.floor(minX / cellSize));
    const maxCellX = Math.min(resolution - 1, Math.floor(maxX / cellSize));
    const minCellY = Math.max(0, Math.floor(minY / cellSize));
    const maxCellY = Math.min(resolution - 1, Math.floor(maxY / cellSize));
    for (let y = minCellY; y <= maxCellY; y += 1) {
      for (let x = minCellX; x <= maxCellX; x += 1) {
        const centerX = (x + 0.5) * cellSize;
        const centerY = (y + 0.5) * cellSize;
        if (!pointInRing(centerX, centerY, outer)) continue;
        let inHole = false;
        for (let i = 1; i < rings.length; i += 1) {
          if (pointInRing(centerX, centerY, rings[i])) {
            inHole = true;
            break;
          }
        }
        if (!inHole) markBlocked(x, y);
      }
    }

    // Mark polygon boundaries too, so narrow footprints cannot disappear between cell centers.
    for (const ring of rings) {
      const points = ring.length / 2;
      for (let i = 0; i < points; i += 1) {
        const next = (i + 1) % points;
        const ax = ring[i * 2];
        const ay = ring[i * 2 + 1];
        const bx = ring[next * 2];
        const by = ring[next * 2 + 1];
        const segments = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / (cellSize * 0.5)));
        for (let segment = 0; segment <= segments; segment += 1) {
          const t = segment / segments;
          markBlocked(Math.floor((ax + (bx - ax) * t) / cellSize), Math.floor((ay + (by - ay) * t) / cellSize));
        }
      }
    }
  }
  return { resolution, blocked };
}

async function makeFloorImage(data: Pick<DecodedTileData, 'grass' | 'parks' | 'water' | 'streets' | 'paths' | 'bridges'>, span: number): Promise<ImageBitmap> {
  const resolution = 512;
  const canvas = new OffscreenCanvas(resolution, resolution);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Could not create tile floor canvas in worker');
  context.fillStyle = FLOOR_BASE_COLOR;
  context.fillRect(0, 0, resolution, resolution);
  for (const layer of ['grass', 'parks', 'water', 'streets', 'paths', 'bridges'] as const) {
    context.fillStyle = FLOOR_COLORS[layer];
    for (const polygon of data[layer].polygons) {
      context.beginPath();
      for (const ring of polygon) {
        if (ring.length < 6) continue;
        context.moveTo((ring[0] / span) * resolution, (ring[1] / span) * resolution);
        for (let index = 2; index < ring.length; index += 2) {
          context.lineTo((ring[index] / span) * resolution, (ring[index + 1] / span) * resolution);
        }
        context.closePath();
      }
      context.fill('evenodd');
    }
  }
  return createImageBitmap(canvas, { imageOrientation: 'flipY' });
}

function computeVertexNormals(positions: Float32Array, indices: Uint32Array): Float32Array {
  const normals = new Float32Array(positions.length);
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i] * 3;
    const b = indices[i + 1] * 3;
    const c = indices[i + 2] * 3;
    const abX = positions[b] - positions[a];
    const abY = positions[b + 1] - positions[a + 1];
    const abZ = positions[b + 2] - positions[a + 2];
    const acX = positions[c] - positions[a];
    const acY = positions[c + 1] - positions[a + 1];
    const acZ = positions[c + 2] - positions[a + 2];
    const nx = abY * acZ - abZ * acY;
    const ny = abZ * acX - abX * acZ;
    const nz = abX * acY - abY * acX;
    normals[a] += nx;
    normals[a + 1] += ny;
    normals[a + 2] += nz;
    normals[b] += nx;
    normals[b + 1] += ny;
    normals[b + 2] += nz;
    normals[c] += nx;
    normals[c + 1] += ny;
    normals[c + 2] += nz;
  }
  for (let i = 0; i < normals.length; i += 3) {
    const length = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
    normals[i] /= length;
    normals[i + 1] /= length;
    normals[i + 2] /= length;
  }
  return normals;
}

function computeBounds(positions: Float32Array): { center: [number, number, number]; radius: number } {
  if (!positions.length) return { center: [0, 0, 0], radius: 0 };
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    min[0] = Math.min(min[0], positions[i]);
    min[1] = Math.min(min[1], positions[i + 1]);
    min[2] = Math.min(min[2], positions[i + 2]);
    max[0] = Math.max(max[0], positions[i]);
    max[1] = Math.max(max[1], positions[i + 1]);
    max[2] = Math.max(max[2], positions[i + 2]);
  }
  const center: [number, number, number] = [
    (min[0] + max[0]) / 2,
    (min[1] + max[1]) / 2,
    (min[2] + max[2]) / 2,
  ];
  let radiusSquared = 0;
  for (let i = 0; i < positions.length; i += 3) {
    const dx = positions[i] - center[0];
    const dy = positions[i + 1] - center[1];
    const dz = positions[i + 2] - center[2];
    radiusSquared = Math.max(radiusSquared, dx * dx + dy * dy + dz * dz);
  }
  return { center, radius: Math.sqrt(radiusSquared) };
}

function appendIndexedFace(accumulator: BuildingAccumulator, a: number, b: number, c: number, desiredNormal: Point3): void {
  const point = (index: number): Point3 => [
    accumulator.positions[index * 3],
    accumulator.positions[index * 3 + 1],
    accumulator.positions[index * 3 + 2],
  ];
  const p0 = point(a);
  const p1 = point(b);
  const p2 = point(c);
  const ab: Point3 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
  const ac: Point3 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
  const normal: Point3 = [
    ab[1] * ac[2] - ab[2] * ac[1],
    ab[2] * ac[0] - ab[0] * ac[2],
    ab[0] * ac[1] - ab[1] * ac[0],
  ];
  const reverse = normal[0] * desiredNormal[0] + normal[1] * desiredNormal[1] + normal[2] * desiredNormal[2] < 0;
  if (reverse) accumulator.indices.push(a, c, b);
  else accumulator.indices.push(a, b, c);
}

function appendExtrudedPolygon(
  accumulator: BuildingAccumulator,
  rings: TilePoint[][],
  extent: number,
  tileSpan: number,
  base: number,
  height: number,
  color: [number, number, number],
  onPolygon: (vertexStart: number, vertexEnd: number, faceStart: number, faceEnd: number, rings: number[][][]) => void,
): void {
  for (const polygon of splitPolygonRings(rings)) {
    const polygonVertexStart = accumulator.positions.length / 3;
    const polygonFaceStart = accumulator.indices.length / 3;
    const polygonRings = [polygon.outer, ...polygon.holes].map(withoutClosingPoint).filter((ring) => ring.length >= 3);
    if (!polygonRings.length) continue;
    const coordinates = polygonRings.map((ring) => ring.map((point) => [
      (point.x / extent) * tileSpan,
      (point.y / extent) * tileSpan,
    ]));
    const ringStarts: number[] = [];
    let vertexCount = 0;
    for (const ring of coordinates) {
      ringStarts.push(vertexCount);
      vertexCount += ring.length;
    }
    const { vertices: flat, holes, dimensions } = flattenRings(coordinates);
    const triangles = earcut(flat, holes, dimensions);
    if (!triangles.length) continue;

    const vertexOffset = accumulator.positions.length / 3;
    const topY = base + height;
    for (let i = 0; i < flat.length; i += 2) {
      const x = flat[i];
      const z = flat[i + 1];
      accumulator.positions.push(x, base, z, x, topY, z);
      accumulator.colors.push(...color, ...color);
    }

    for (let i = 0; i < triangles.length; i += 3) {
      const a = triangles[i];
      const b = triangles[i + 1];
      const c = triangles[i + 2];
      // Reuse earcut's hole-aware triangulation for both closed end caps.
      appendIndexedFace(accumulator, vertexOffset + a * 2 + 1, vertexOffset + b * 2 + 1, vertexOffset + c * 2 + 1, [0, 1, 0]);
      appendIndexedFace(accumulator, vertexOffset + a * 2, vertexOffset + b * 2, vertexOffset + c * 2, [0, -1, 0]);
    }

    for (let ringIndex = 0; ringIndex < polygonRings.length; ringIndex += 1) {
      const ring = polygonRings[ringIndex];
      const area = signedArea(ring);
      const isHole = ringIndex > 0;
      const rightSideIsExterior = isHole ? area < 0 : area > 0;
      const ringStart = ringStarts[ringIndex];
      for (let i = 0; i < ring.length; i += 1) {
        const next = (i + 1) % ring.length;
        const a = ring[i];
        const b = ring[next];
        const dx = b.x - a.x;
        const dz = b.y - a.y;
        const side = rightSideIsExterior ? 1 : -1;
        const normal: Point3 = [dz * side, 0, -dx * side];
        const bottomA = vertexOffset + (ringStart + i) * 2;
        const topA = bottomA + 1;
        const bottomB = vertexOffset + (ringStart + next) * 2;
        const topB = bottomB + 1;
        appendIndexedFace(accumulator, bottomA, topA, topB, normal);
        appendIndexedFace(accumulator, bottomA, topB, bottomB, normal);
      }
    }
    onPolygon(polygonVertexStart, accumulator.positions.length / 3, polygonFaceStart, accumulator.indices.length / 3, coordinates);
  }
}

function lineToRibbon(line: TilePoint[], halfWidth: number): TilePoint[] {
  const points = simplify(line, GEOMETRY_SIMPLIFY_TOLERANCE, true)
    .filter((point, index, simplified) => index === 0 || point.x !== simplified[index - 1].x || point.y !== simplified[index - 1].y);
  if (points.length < 2) return [];
  const left: TilePoint[] = [];
  const right: TilePoint[] = [];
  for (let i = 0; i < points.length; i += 1) {
    const previous = points[Math.max(0, i - 1)];
    const current = points[i];
    const next = points[Math.min(points.length - 1, i + 1)];
    const prevLength = Math.hypot(current.x - previous.x, current.y - previous.y) || 1;
    const nextLength = Math.hypot(next.x - current.x, next.y - current.y) || 1;
    const prevNormal = { x: -(current.y - previous.y) / prevLength, y: (current.x - previous.x) / prevLength };
    const nextNormal = { x: -(next.y - current.y) / nextLength, y: (next.x - current.x) / nextLength };
    let mx = prevNormal.x + nextNormal.x;
    let my = prevNormal.y + nextNormal.y;
    const miterLength = Math.hypot(mx, my) || 1;
    mx /= miterLength;
    my /= miterLength;
    const denominator = Math.max(0.25, Math.abs(mx * nextNormal.x + my * nextNormal.y));
    const miter = Math.min(halfWidth * 3, halfWidth / denominator);
    left.push({ x: current.x + mx * miter, y: current.y + my * miter });
    right.push({ x: current.x - mx * miter, y: current.y - my * miter });
  }
  return [...left, ...right.reverse()];
}

function roadSurface(properties: VectorTileFeature['properties']): 'street' | 'path' | null {
  const category = String(properties.class ?? '');
  const subclass = String(properties.subclass ?? '');
  if (category === 'path' || category === 'pier' || ['footway', 'pedestrian', 'steps', 'cycleway', 'platform', 'corridor'].includes(subclass)) return 'path';
  if (['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'residential', 'service', 'busway'].includes(category)) return 'street';
  return null;
}

function transportationWidthMeters(properties: VectorTileFeature['properties'], surface: 'street' | 'path'): number {
  const category = String(properties.class ?? '');
  const subclass = String(properties.subclass ?? '');
  if (surface === 'path') {
    if (subclass === 'steps') return 2.5;
    if (subclass === 'platform' || category === 'pier') return 4.5;
    return 3;
  }
  if (category === 'motorway') return 14;
  if (category === 'trunk' || category === 'primary') return 11;
  if (category === 'secondary' || category === 'tertiary') return 9;
  if (category === 'busway') return 8;
  if (category === 'service') return 4.5;
  return 6;
}

/** Decodes vector tile bytes into render-ready geometry. */
export class TileDecoder {
  async decode(bytes: ArrayBuffer, tile: TileCoordinate): Promise<DecodedTileData> {
    const vectorTile = new VectorTile(new PbfReader(new Uint8Array(bytes)));
    const tileCount = 2 ** tile.z;
    const normalizedTileY = (tile.y + 0.5) / tileCount;
    const latitude = Math.atan(Math.sinh(Math.PI * (1 - 2 * normalizedTileY)));
    const context: TileDecodeContext = {
      tileCount,
      tileSpan: (EARTH_CIRCUMFERENCE / tileCount) * WORLD_SCALE,
      latitude,
      metersToWorldScale: WORLD_SCALE / Math.cos(latitude),
    };
    const transportation = this.processTransportation(vectorTile.layers.transportation, context);
    const buildings = this.processBuildings(vectorTile.layers.building, context);
    const water = this.processWater(vectorTile.layers.water, context);
    const grass = this.processGrass(vectorTile.layers.landcover, vectorTile.layers.landuse, context);
    const parks = this.processParks(vectorTile.layers.landcover, vectorTile.layers.landuse, vectorTile.layers.park, context);
    const floor = {
      bridges: transportation.bridges,
      streets: transportation.streets,
      paths: transportation.paths,
      water,
      grass,
      parks,
    };
    return {
      ...floor,
      buildings,
      floorImage: await makeFloorImage(floor, context.tileSpan),
      walkability: makeWalkabilityMask([...buildings.footprints, ...water.polygons], context.tileSpan),
    };
  }

  private processBuildings(layer: VectorTileLayer | undefined, context: TileDecodeContext): BuildingGeometryData {
    const accumulator: BuildingAccumulator = { positions: [], colors: [], indices: [] };
    const vertexRanges: number[] = [];
    const faceRanges: number[] = [];
    const footprints: Float32Array[][] = [];
    if (layer) {
      const extent = layer.extent || FALLBACK_EXTENT;
      for (let i = 0; i < layer.length; i += 1) {
        const feature = layer.feature(i);
        if (feature.type !== 3) continue;
        const properties = feature.properties ?? {};
        // Liberty excludes relation outlines, which otherwise overlap their building parts.
        if (Object.hasOwn(properties, 'hide_3d')) continue;
        const rings = feature.loadGeometry();
        if (!rings.length) continue;

        const rawHeight = Number(properties.render_height ?? properties.height ?? 10);
        const rawBase = Number(properties.render_min_height ?? properties.min_height ?? 0);
        const heightMeters = Number.isFinite(rawHeight) && rawHeight > 0 ? rawHeight : 10;
        const baseMeters = Number.isFinite(rawBase) && rawBase > 0 ? rawBase : 0;
        const height = Math.max(0.15, Math.min(300, heightMeters - baseMeters) * context.metersToWorldScale * BUILDING_HEIGHT_EXAGGERATION);
        const base = Math.max(0, Math.min(300, baseMeters) * context.metersToWorldScale * BUILDING_HEIGHT_EXAGGERATION);
        const heightTint = Math.min(1, height / 15);
        const color: [number, number, number] = [0.83 - heightTint * 0.18, 0.76 - heightTint * 0.15, 0.66 - heightTint * 0.12];
        appendExtrudedPolygon(accumulator, rings, extent, context.tileSpan, base, height, color, (vertexStart, vertexEnd, faceStart, faceEnd, polygonRings) => {
          vertexRanges.push(vertexStart, vertexEnd);
          faceRanges.push(faceStart, faceEnd);
          footprints.push(polygonRings.map((ring) => new Float32Array(ring.flat())));
        });
      }
    }
    const positions = new Float32Array(accumulator.positions);
    const indices = new Uint32Array(accumulator.indices);
    return {
      positions,
      colors: new Float32Array(accumulator.colors),
      indices,
      normals: computeVertexNormals(positions, indices),
      bounds: computeBounds(positions),
      vertexRanges: new Uint32Array(vertexRanges),
      faceRanges: new Uint32Array(faceRanges),
      footprints,
    };
  }

  private processTransportation(layer: VectorTileLayer | undefined, context: TileDecodeContext): TransportationSurfaces {
    const bridges: FloorAccumulator = { polygons: [] };
    const streets: FloorAccumulator = { polygons: [] };
    const paths: FloorAccumulator = { polygons: [] };
    if (!layer) return { bridges: floorData(bridges), streets: floorData(streets), paths: floorData(paths) };

    const extent = layer.extent || FALLBACK_EXTENT;
    for (let i = 0; i < layer.length; i += 1) {
      const feature = layer.feature(i);
      const properties = feature.properties ?? {};
      if (feature.type !== 2 && feature.type !== 3) continue;
      const isBridge = properties.brunnel === 'bridge' || properties.class === 'bridge' || properties.subclass === 'bridge';
      if (properties.brunnel === 'tunnel') continue;
      const surface = roadSurface(properties);
      if (!isBridge && !surface) continue;
      const target = isBridge ? bridges : surface === 'path' ? paths : streets;
      if (feature.type === 3) {
        addPolygon(target, feature.loadGeometry(), extent, context.tileSpan);
        continue;
      }
      const widthClass = surface ?? 'street';
      const halfWidth = (transportationWidthMeters(properties, widthClass) * context.tileCount * extent)
        / (2 * EARTH_CIRCUMFERENCE * Math.cos(context.latitude));
      for (const line of feature.loadGeometry()) {
        const footprint = lineToRibbon(line, halfWidth);
        if (footprint.length >= 3) addPolygon(target, [footprint], extent, context.tileSpan);
      }
    }
    return { bridges: floorData(bridges), streets: floorData(streets), paths: floorData(paths) };
  }

  private processWater(layer: VectorTileLayer | undefined, context: TileDecodeContext): FloorGeometryData {
    const accumulator: FloorAccumulator = { polygons: [] };
    addPolygonLayer(layer, accumulator, FALLBACK_EXTENT, context.tileSpan);
    return floorData(accumulator);
  }

  private processGrass(
    landcover: VectorTileLayer | undefined,
    landuse: VectorTileLayer | undefined,
    context: TileDecodeContext,
  ): FloorGeometryData {
    const accumulator: FloorAccumulator = { polygons: [] };
    addPolygonLayer(landcover, accumulator, FALLBACK_EXTENT, context.tileSpan, (feature) => feature.properties.class === 'grass' && feature.properties.subclass !== 'park');
    addPolygonLayer(landuse, accumulator, FALLBACK_EXTENT, context.tileSpan, (feature) => GRASS_LANDUSE_CLASSES.has(String(feature.properties.class)));
    return floorData(accumulator);
  }

  private processParks(
    landcover: VectorTileLayer | undefined,
    landuse: VectorTileLayer | undefined,
    parkLayer: VectorTileLayer | undefined,
    context: TileDecodeContext,
  ): FloorGeometryData {
    const accumulator: FloorAccumulator = { polygons: [] };
    addPolygonLayer(landcover, accumulator, FALLBACK_EXTENT, context.tileSpan, (feature) => feature.properties.class === 'grass' && feature.properties.subclass === 'park');
    addPolygonLayer(landuse, accumulator, FALLBACK_EXTENT, context.tileSpan, (feature) => feature.properties.class === 'park');
    addPolygonLayer(parkLayer, accumulator, FALLBACK_EXTENT, context.tileSpan, (feature) => PARK_BOUNDARY_CLASSES.has(String(feature.properties.class)));
    return floorData(accumulator);
  }
}

const TILE_STREAM_CONFIG = { maxConcurrentDownloads: 6, maxCacheSize: 1024, maxCacheBytes: 512 * 1024 * 1024, minBuildingZoom: 13, maxBuildingZoom: 14, tileBufferRadius: 3 };
const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

/** Streams tiles through a decode worker and emits each cached tile as it becomes ready. */
export class Tiles extends TypedEmitter<TilesEvents> {
  private readonly worker: Worker;
  private nextDecodeId = 1;
  private readonly decodeRequests = new Map<number, {
    resolve: (data: DecodedTileData) => void;
    reject: (error: Error) => void;
  }>();
  private readonly cache: LRUCache<string, LoadedTile>;
  private readonly inflight = new Set<string>();
  private readonly queuedKeys = new Set<string>();
  private readonly queue: TileCoordinate[] = [];
  private workerError: Error | null = null;
  private activeDownloads = 0;
  private tileTemplate = '';
  private sourceZoom = TILE_STREAM_CONFIG.maxBuildingZoom;
  private sourceMaxZoom = TILE_STREAM_CONFIG.maxBuildingZoom;
  private desiredKeys = new Set<string>();
  private lastStreamKey = '';
  private ready = false;
  private centerTile: TileCoordinate = { x: 8192, y: 8192, z: 14 };

  constructor() {
    super();
    this.cache = new LRUCache<string, LoadedTile>({
      max: TILE_STREAM_CONFIG.maxCacheSize,
      maxSize: TILE_STREAM_CONFIG.maxCacheBytes,
      sizeCalculation: (tile) => this.estimateTileBytes(tile),
    });
    this.worker = new Worker(new URL('./tiles.worker.ts', import.meta.url), { type: 'module' });
    this.worker.addEventListener('message', this.handleDecodeResult);
    this.worker.addEventListener('error', this.handleWorkerError);
  }

  /** Load a fixed tile buffer around the supplied XYZ center, clamping zoom to the source range. */
  load(x: number, y: number, z: number): void {
    this.setCenterTile(x, y, z);
    this.updateWantedTiles();
  }

  async initialize(): Promise<number> {
    const styleResponse = await fetch('https://tiles.openfreemap.org/styles/liberty');
    if (!styleResponse.ok) throw new Error(`Style request failed (${styleResponse.status})`);
    const style = await styleResponse.json() as { sources: Record<string, { type?: string; url?: string }> };
    const source = Object.values(style.sources).find((candidate) => candidate.type === 'vector' && candidate.url);
    if (!source?.url) throw new Error('No vector tile source found');
    const metadataResponse = await fetch(source.url);
    if (!metadataResponse.ok) throw new Error(`Tile metadata request failed (${metadataResponse.status})`);
    const metadata = await metadataResponse.json() as { tiles?: string[]; maxzoom?: number };
    if (!metadata.tiles?.length) throw new Error('No vector tile URLs found');

    this.tileTemplate = metadata.tiles[0];
    const advertisedMaxZoom = Number(metadata.maxzoom ?? TILE_STREAM_CONFIG.maxBuildingZoom);
    this.sourceMaxZoom = Math.min(TILE_STREAM_CONFIG.maxBuildingZoom, Math.max(0,
      Number.isFinite(advertisedMaxZoom) ? Math.floor(advertisedMaxZoom) : TILE_STREAM_CONFIG.maxBuildingZoom));
    this.setCenterTile(this.centerTile.x, this.centerTile.y, this.centerTile.z);
    this.ready = true;
    this.lastStreamKey = '';
    this.updateWantedTiles(true);
    return this.sourceMaxZoom;
  }

  private estimateTileBytes(tile: LoadedTile): number {
    const measure = (value: unknown): number => {
      if (value instanceof ImageBitmap) return value.width * value.height * 4;
      if (ArrayBuffer.isView(value)) return value.byteLength;
      if (Array.isArray(value)) return value.reduce((sum, item) => sum + measure(item), 0);
      if (value && typeof value === 'object') return Object.values(value).reduce((sum, item) => sum + measure(item), 0);
      return 0;
    };
    return Math.max(1, measure(tile.data));
  }

  private tileKey(tile: TileCoordinate): string { return `${tile.z}/${tile.x}/${tile.y}`; }

  private updateWantedTiles(force = false): void {
    if (!this.ready) return;
    const center = this.centerTile;
    const radius = TILE_STREAM_CONFIG.tileBufferRadius;
    const streamKey = `${this.sourceZoom}/${center.x}/${center.y}/${radius}`;
    if (!force && streamKey === this.lastStreamKey) return;
    this.lastStreamKey = streamKey;

    const count = 2 ** this.sourceZoom;
    const wanted = new Map<string, TileCoordinate>();
    for (let y = Math.max(0, center.y - radius); y <= Math.min(count - 1, center.y + radius); y += 1) {
      for (let x = center.x - radius; x <= center.x + radius; x += 1) {
        const tile = { x, y, z: this.sourceZoom };
        wanted.set(this.tileKey(tile), tile);
      }
    }
    this.desiredKeys = new Set(wanted.keys());
    for (const key of [...this.queuedKeys]) {
      if (!this.desiredKeys.has(key)) this.queuedKeys.delete(key);
    }
    for (let index = this.queue.length - 1; index >= 0; index -= 1) {
      if (!this.queuedKeys.has(this.tileKey(this.queue[index]))) this.queue.splice(index, 1);
    }
    const nearestFirst = [...wanted.values()].sort((a, b) =>
      Math.hypot(a.x - center.x, a.y - center.y) - Math.hypot(b.x - center.x, b.y - center.y));
    for (const tile of nearestFirst) {
      const key = this.tileKey(tile);
      const cached = this.cache.get(key);
      if (cached) {
        this.emit('tile:ready', cached);
        continue;
      }
      if (this.inflight.has(key) || this.queuedKeys.has(key)) continue;
      this.queue.push(tile);
      this.queuedKeys.add(key);
    }
    this.pumpQueue();
  }

  private decodeInWorker(bytes: ArrayBuffer, tile: TileCoordinate): Promise<DecodedTileData> {
    if (this.workerError) return Promise.reject(this.workerError);
    const id = this.nextDecodeId++;
    return new Promise<DecodedTileData>((resolve, reject) => {
      this.decodeRequests.set(id, { resolve, reject });
      try {
        this.worker.postMessage({ id, tile, bytes }, [bytes]);
      } catch (cause) {
        this.decodeRequests.delete(id);
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });
  }

  private readonly handleDecodeResult = (event: MessageEvent<TileDecodeResponse>): void => {
    const request = this.decodeRequests.get(event.data.id);
    if (!request) return;
    this.decodeRequests.delete(event.data.id);
    if (event.data.error) request.reject(new Error(event.data.error));
    else if (event.data.data) request.resolve(event.data.data);
    else request.reject(new Error('Tile worker returned an empty result'));
  };

  private readonly handleWorkerError = (event: ErrorEvent): void => {
    this.workerError = new Error(event.message || 'Tile decoding worker failed');
    for (const request of this.decodeRequests.values()) request.reject(this.workerError);
    this.decodeRequests.clear();
  };

  private async download(tile: TileCoordinate): Promise<ArrayBuffer> {
    const count = 2 ** tile.z;
    const x = ((tile.x % count) + count) % count;
    const url = this.tileTemplate.replace('{z}', String(tile.z)).replace('{x}', String(x)).replace('{y}', String(tile.y));
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Tile request failed (${response.status})`);
    return response.arrayBuffer();
  }

  private pumpQueue(): void {
    while (this.activeDownloads < TILE_STREAM_CONFIG.maxConcurrentDownloads && this.queue.length) {
      const tile = this.queue.shift()!;
      const key = this.tileKey(tile);
      this.queuedKeys.delete(key);
      if (!this.desiredKeys.has(key) || this.inflight.has(key) || this.cache.has(key)) continue;
      this.inflight.add(key);
      this.activeDownloads += 1;
      void this.loadTile(tile).catch((cause: unknown) => {
        console.warn(`Could not fetch/decode tile ${this.tileKey(tile)}`, cause);
      }).finally(() => {
        this.inflight.delete(key);
        this.activeDownloads -= 1;
        this.pumpQueue();
      });
    }
  }

  private async loadTile(tile: TileCoordinate): Promise<void> {
    const key = this.tileKey(tile);
    const bytes = await this.download(tile);
    if (!this.desiredKeys.has(key)) return;
    const data = await this.decodeInWorker(bytes, tile);
    if (!this.desiredKeys.has(key)) return;
    const loaded: LoadedTile = { ...tile, key, data };
    this.cache.set(key, loaded);
    this.emit('tile:ready', loaded);
  }

  private setCenterTile(x: number, y: number, requestedZoom: number): void {
    const inputZoom = Math.max(0, Math.floor(requestedZoom));
    const minZoom = Math.min(TILE_STREAM_CONFIG.minBuildingZoom, this.sourceMaxZoom);
    const zoom = clamp(inputZoom, minZoom, this.sourceMaxZoom);
    const scale = 2 ** (inputZoom - zoom);
    const count = 2 ** zoom;
    const nextCenter = {
      x: scale >= 1 ? Math.floor(x / scale) : Math.floor((x + 0.5) / scale),
      y: clamp(scale >= 1 ? Math.floor(y / scale) : Math.floor((y + 0.5) / scale), 0, count - 1),
      z: zoom,
    };
    if (nextCenter.x !== this.centerTile.x || nextCenter.y !== this.centerTile.y || nextCenter.z !== this.sourceZoom) {
      this.lastStreamKey = '';
    }
    this.sourceZoom = zoom;
    this.centerTile = nextCenter;
  }

}
