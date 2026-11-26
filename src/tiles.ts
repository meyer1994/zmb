import * as THREE from 'three';
import { VectorTile } from '@mapbox/vector-tile';
import type { VectorTileFeature, VectorTileLayer } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import TypedEmitterModule from 'tiny-typed-emitter';
import type { TypedEmitter as TypedEmitterInstance } from 'tiny-typed-emitter';

export const BUILDING_PALETTE = ['#d4be96', '#c7b189', '#dfcba5', '#bda77f', '#e0c99c', '#cdbb9d'];
export const LAND_PALETTE = {
  grass: '#adbf8b',
  park: '#9eb47b',
  wood: '#81986d',
  pitch: '#c0bd8d',
};
export const ROAD_PALETTE = {
  motorway: '#d5ad75',
  primary: '#e4c38d',
  secondary: '#ead7b1',
  local: '#f0e5cf',
  path: '#d7c5a0',
  bridge: '#ddc292',
};

const makeFlatMaterial = (color: string) => new THREE.MeshBasicMaterial({
  color,
  side: THREE.DoubleSide,
  depthTest: false,
  depthWrite: false,
  toneMapped: false,
});
const makeFlatVertexMaterial = () => new THREE.MeshBasicMaterial({
  color: '#ffffff',
  vertexColors: true,
  side: THREE.DoubleSide,
  depthTest: false,
  depthWrite: false,
  toneMapped: false,
});

export const materials = {
  flat: {
    ground: makeFlatMaterial('#aab88c'),
    land: makeFlatVertexMaterial(),
    water: makeFlatMaterial('#82b5bd'),
    building: makeFlatVertexMaterial(),
    road: makeFlatVertexMaterial(),
  },
  ground: new THREE.MeshStandardMaterial({ color: '#aab88c', roughness: 1, flatShading: true }),
  land: new THREE.MeshStandardMaterial({ color: '#ffffff', vertexColors: true, roughness: 1, flatShading: true }),
  water: new THREE.MeshStandardMaterial({ color: '#82b5bd', roughness: 0.88, flatShading: true }),
  building: new THREE.MeshStandardMaterial({ color: '#ffffff', vertexColors: true, roughness: 0.94, flatShading: true }),
  road: new THREE.MeshStandardMaterial({ color: '#ffffff', vertexColors: true, roughness: 1, flatShading: true, side: THREE.DoubleSide }),
};

const EARTH_CIRCUMFERENCE = 40075016.68557849;
const TILE_EXTENT_FALLBACK = 4096;
type TileNumericArray = Float32Array | Uint16Array | Uint32Array;
type GeometryBuckets = Map<string, THREE.BufferGeometry[]>;
interface TilePoint { x: number; y: number }
interface PolygonRings { outer: TilePoint[]; holes: TilePoint[][] }
export interface TileConversionDescriptor { tileY: number; tileZoom: number }
export interface ConvertedBufferAttribute { array: TileNumericArray; itemSize: number; normalized: boolean }
export interface ConvertedTileMesh {
  attributes: Record<string, ConvertedBufferAttribute>;
  index: { array: Uint16Array | Uint32Array } | null;
  bounds: { center: [number, number, number]; radius: number };
  materialKey: string;
  isTerrain: boolean;
  renderOrder: number;
  baseRenderOrder: number;
}
export interface ConvertedTileData {
  meshes: ConvertedTileMesh[];
  buildingBounds: Float32Array;
  transferables: Transferable[];
}

function latitudeAtTileY(y: number, zoom: number): number {
  const normalizedY = (y + 0.5) / (2 ** zoom);
  return THREE.MathUtils.radToDeg(Math.atan(Math.sinh(Math.PI * (1 - 2 * normalizedY))));
}

function signedArea(ring: TilePoint[]): number {
  let area = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    area += ring[j].x * ring[i].y - ring[i].x * ring[j].y;
  }
  return area / 2;
}

function splitPolygonRings(rings: TilePoint[][]): PolygonRings[] {
  const polygons = [];
  let current = null;
  for (const ring of rings) {
    if (!ring || ring.length < 3) continue;
    // OpenMapTiles exterior rings have positive signed area in tile coordinates;
    // interior rings are negative and follow their owning exterior ring.
    if (signedArea(ring) > 0 || !current) {
      current = { outer: ring, holes: [] };
      polygons.push(current);
    } else {
      current.holes.push(ring);
    }
  }
  return polygons;
}

function ringToShapePoints(ring: TilePoint[], unitsPerPoint: number): THREE.Vector2[] {
  const points = ring.map((point) => new THREE.Vector2(point.x * unitsPerPoint, -point.y * unitsPerPoint));
  if (points.length > 1 && points[0].distanceToSquared(points[points.length - 1]) < 1e-8) points.pop();
  return points;
}

function createShape(polygon: PolygonRings, unitsPerPoint: number): THREE.Shape | null {
  let outer = ringToShapePoints(polygon.outer, unitsPerPoint);
  if (outer.length < 3) return null;
  if (!THREE.ShapeUtils.isClockWise(outer)) outer = outer.reverse();
  const shape = new THREE.Shape();
  shape.moveTo(outer[0].x, outer[0].y);
  for (let i = 1; i < outer.length; i += 1) shape.lineTo(outer[i].x, outer[i].y);
  shape.closePath();

  for (const sourceHole of polygon.holes) {
    let hole = ringToShapePoints(sourceHole, unitsPerPoint);
    if (hole.length < 3) continue;
    if (THREE.ShapeUtils.isClockWise(hole)) hole = hole.reverse();
    const path = new THREE.Path();
    path.moveTo(hole[0].x, hole[0].y);
    for (let i = 1; i < hole.length; i += 1) path.lineTo(hole[i].x, hole[i].y);
    path.closePath();
    shape.holes.push(path);
  }
  return shape;
}

function polygonGeometries(rings: TilePoint[][], unitsPerPoint: number, height = 0, extruded = false): THREE.BufferGeometry[] {
  const geometries = [];
  for (const polygon of splitPolygonRings(rings)) {
    const shape = createShape(polygon, unitsPerPoint);
    if (!shape) continue;
    const geometry = extruded
      ? new THREE.ExtrudeGeometry(shape, { depth: Math.max(height, 0.1), bevelEnabled: false, curveSegments: 1 })
      : new THREE.ShapeGeometry(shape);
    geometry.rotateX(-Math.PI / 2);
    geometries.push(geometry);
  }
  return geometries;
}

function addBucket(buckets: GeometryBuckets, name: string, geometry: THREE.BufferGeometry | null): void {
  if (!geometry || geometry.getAttribute('position').count === 0) {
    geometry?.dispose();
    return;
  }
  if (!buckets.has(name)) buckets.set(name, []);
  buckets.get(name).push(geometry);
}

function mergeBuckets(group: THREE.Group, buckets: GeometryBuckets, materialMap: Map<string, THREE.Material>, verticalOffset = 0, renderOrder = 0, materialKey = 'water'): void {
  for (const [name, geometries] of buckets) {
    if (!geometries.length) continue;
    const merged = geometries.length === 1 ? geometries[0] : mergeGeometries(geometries, false);
    for (const geometry of geometries) if (geometry !== merged) geometry.dispose();
    if (!merged) continue;
    if (verticalOffset !== 0) merged.translate(0, verticalOffset, 0);
    merged.computeBoundingSphere();
    const mesh = new THREE.Mesh(merged, materialMap.get(name));
    mesh.renderOrder = renderOrder;
    mesh.userData.baseRenderOrder = renderOrder;
    mesh.userData.materialKey = materialKey;
    mesh.frustumCulled = true;
    group.add(mesh);
  }
}

function mergeColorBuckets(group: THREE.Group, buckets: GeometryBuckets, colorByBucket: Map<string, string> | Record<string, string>, material: THREE.Material, verticalOffset = 0, renderOrder = 0, materialKey = 'land'): void {
  const geometries = [];
  for (const [name, bucketGeometries] of buckets) {
    const colorValue = colorByBucket instanceof Map ? colorByBucket.get(name) : colorByBucket[name];
    if (!colorValue) continue;
    const color = new THREE.Color(colorValue);
    for (const geometry of bucketGeometries) {
      const vertexCount = geometry.getAttribute('position').count;
      const colors = new Float32Array(vertexCount * 3);
      for (let i = 0; i < vertexCount; i += 1) {
        const offset = i * 3;
        colors[offset] = color.r;
        colors[offset + 1] = color.g;
        colors[offset + 2] = color.b;
      }
      geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      geometries.push(geometry);
    }
  }

  if (!geometries.length) return;
  const merged = geometries.length === 1 ? geometries[0] : mergeGeometries(geometries, false);
  for (const geometry of geometries) if (geometry !== merged) geometry.dispose();
  if (!merged) return;
  if (verticalOffset !== 0) merged.translate(0, verticalOffset, 0);
  merged.computeBoundingSphere();
  const mesh = new THREE.Mesh(merged, material);
  mesh.renderOrder = renderOrder;
  mesh.userData.baseRenderOrder = renderOrder;
  mesh.userData.materialKey = materialKey;
  mesh.frustumCulled = true;
  group.add(mesh);
}

function featureMaterialIndex(feature: VectorTileFeature, index: number): number {
  let value = Number(feature.id ?? index * 31 + Number(feature.properties?.render_height ?? 0));
  value = Math.abs(Math.trunc(value));
  return value % BUILDING_PALETTE.length;
}

interface RoadStyle { material: string; width: number; bridge: boolean }

function getRoadStyle(properties: VectorTileFeature['properties']): RoadStyle | null {
  const category = properties.class;
  const subclass = properties.subclass;
  if (properties.brunnel === 'bridge' || category === 'bridge' || subclass === 'bridge') {
    return { material: 'bridge', width: 8, bridge: true };
  }
  if (category === 'motorway') return { material: 'motorway', width: 16, bridge: false };
  if (category === 'trunk' || category === 'primary') return { material: 'primary', width: 12, bridge: false };
  if (category === 'secondary' || category === 'tertiary') return { material: 'secondary', width: 9, bridge: false };
  if (category === 'minor' || category === 'residential') return { material: 'local', width: 6, bridge: false };
  if (category === 'service' || category === 'transit') return { material: 'local', width: 4, bridge: false };
  if (category === 'path' || subclass === 'pedestrian') return { material: 'path', width: 3.2, bridge: false };
  if (category === 'pier' || subclass === 'pier') return { material: 'bridge', width: 9, bridge: true };
  if (category === 'ferry' || category === 'aerialway') return { material: 'path', width: 2.5, bridge: false };
  return null;
}

function createRoadRibbon(lines: TilePoint[][], unitsPerPoint: number, width: number, height: number): THREE.BufferGeometry | null {
  const positions = [];
  const uvs = [];
  const indices = [];
  const halfWidth = width / 2;

  for (const line of lines) {
    const pts = line.map((point) => ({ x: point.x * unitsPerPoint, z: point.y * unitsPerPoint }));
    if (pts.length < 2) continue;
    const startVertex = positions.length / 3;
    for (let i = 0; i < pts.length; i += 1) {
      const previous = pts[Math.max(0, i - 1)];
      const next = pts[Math.min(pts.length - 1, i + 1)];
      let tx = next.x - previous.x;
      let tz = next.z - previous.z;
      const length = Math.hypot(tx, tz);
      if (length < 1e-5) {
        tx = 1;
        tz = 0;
      } else {
        tx /= length;
        tz /= length;
      }
      const normalX = -tz;
      const normalZ = tx;
      const half = i === 0 || i === pts.length - 1 ? halfWidth : Math.min(halfWidth * 1.45, halfWidth / Math.max(0.65, Math.abs(normalX * -tz + normalZ * tx)));
      const point = pts[i];
      positions.push(point.x + normalX * half, height, point.z + normalZ * half);
      positions.push(point.x - normalX * half, height, point.z - normalZ * half);
      uvs.push(0, i / (pts.length - 1), 1, i / (pts.length - 1));
      if (i > 0) {
        const current = startVertex + i * 2;
        const prior = current - 2;
        indices.push(prior, current, prior + 1, prior + 1, current, current + 1);
      }
    }
  }

  if (!positions.length) return null;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function groundTile(span: number, flatMode: boolean): THREE.Mesh {
  const geometry = new THREE.PlaneGeometry(span, span);
  geometry.rotateX(-Math.PI / 2);
  geometry.translate(span / 2, -1.2, span / 2);
  const mesh = new THREE.Mesh(geometry, flatMode ? materials.flat.ground : materials.ground);
  mesh.userData.isTerrain = true;
  mesh.userData.materialKey = flatMode ? 'flat-ground' : 'ground';
  mesh.userData.baseRenderOrder = 0;
  mesh.renderOrder = 0;
  return mesh;
}

function buildTile(vectorTile: VectorTile, descriptor: TileConversionDescriptor): THREE.Group {
  const group = new THREE.Group();
  const tileCount = 2 ** descriptor.tileZoom;
  const span = EARTH_CIRCUMFERENCE / tileCount;
  const tileLatitude = latitudeAtTileY(descriptor.tileY, descriptor.tileZoom);
  const localScale = Math.cos(THREE.MathUtils.degToRad(tileLatitude));
  // At small vector-tile zooms there are no buildings; render land/water/roads as
  // ordered flat layers instead of relying on sub-pixel height offsets and depth precision.
  const flatMode = descriptor.tileZoom <= 12;
  const buildingBounds: number[] = [];
  const buildingColors = new Map<string, string>();
  const waterBuckets = new Map<string, THREE.BufferGeometry[]>([['water', []]]);
  const landBuckets = new Map<string, THREE.BufferGeometry[]>([['grass', []], ['park', []], ['wood', []], ['pitch', []]]);
  const roadBuckets = new Map<string, THREE.BufferGeometry[]>(Object.keys(ROAD_PALETTE).map((key): [string, THREE.BufferGeometry[]] => [key, []]));
  const buildings = new Map<string, THREE.BufferGeometry[]>(BUILDING_PALETTE.map((_, index): [string, THREE.BufferGeometry[]] => [`building-${index}`, []]));
  const unitsForLayer = (layer: VectorTileLayer): number => span / (layer.extent || TILE_EXTENT_FALLBACK);

  group.add(groundTile(span, flatMode));

  const waterLayer = vectorTile.layers.water;
  if (waterLayer) {
    for (let i = 0; i < waterLayer.length; i += 1) {
      const feature = waterLayer.feature(i);
      if (feature.type !== 3) continue;
      const units = unitsForLayer(waterLayer);
      for (const geometry of polygonGeometries(feature.loadGeometry(), units)) addBucket(waterBuckets, 'water', geometry);
    }
  }

  const landcover = vectorTile.layers.landcover;
  if (landcover) {
    for (let i = 0; i < landcover.length; i += 1) {
      const feature = landcover.feature(i);
      if (feature.type !== 3) continue;
      const subclass = feature.properties.subclass ?? feature.properties.class;
      const bucket = subclass === 'wood' || subclass === 'forest' ? 'wood' : subclass === 'park' ? 'park' : 'grass';
      for (const geometry of polygonGeometries(feature.loadGeometry(), unitsForLayer(landcover))) addBucket(landBuckets, bucket, geometry);
    }
  }

  const landuse = vectorTile.layers.landuse;
  if (landuse) {
    for (let i = 0; i < landuse.length; i += 1) {
      const feature = landuse.feature(i);
      if (feature.type !== 3) continue;
      const category = String(feature.properties.class ?? '');
      if (!['park', 'playground', 'pitch', 'garden', 'grass', 'recreation_ground'].includes(category)) continue;
      const bucket = category === 'pitch' ? 'pitch' : 'park';
      for (const geometry of polygonGeometries(feature.loadGeometry(), unitsForLayer(landuse))) addBucket(landBuckets, bucket, geometry);
    }
  }

  const buildingsLayer = vectorTile.layers.building;
  if (buildingsLayer) {
    for (let i = 0; i < buildingsLayer.length; i += 1) {
      const feature = buildingsLayer.feature(i);
      if (feature.type !== 3) continue;
      const rawHeight = Number(feature.properties.render_height);
      const rawBase = Number(feature.properties.render_min_height);
      const height = Math.max(4, Math.min(260, Number.isFinite(rawHeight) && rawHeight > 0 ? rawHeight : 8)) * localScale;
      const base = Math.max(0, Math.min(height - 1, (Number.isFinite(rawBase) ? rawBase : 0) * localScale));
      const index = featureMaterialIndex(feature, i);
      const bucket = `building-${index}`;
      const units = unitsForLayer(buildingsLayer);
      const rings = feature.loadGeometry();
      for (const polygon of splitPolygonRings(rings)) {
        const xs = polygon.outer.map((point) => point.x * units);
        const zs = polygon.outer.map((point) => point.y * units);
        buildingBounds.push(Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs), height);
      }
      for (const geometry of polygonGeometries(rings, units, height - base, true)) {
        geometry.translate(0, base, 0);
        addBucket(buildings, bucket, geometry);
      }
      buildingColors.set(bucket, BUILDING_PALETTE[index]);
    }
  }

  const transport = vectorTile.layers.transportation;
  if (transport) {
    for (let i = 0; i < transport.length; i += 1) {
      const feature = transport.feature(i);
      const style = getRoadStyle(feature.properties);
      if (!style) continue;
      const bucket = style.material;
      const units = unitsForLayer(transport);
      const deckHeight = (style.bridge ? 8 : 0.12) * localScale;
      if (feature.type === 2) {
        const width = style.width * localScale;
        addBucket(roadBuckets, bucket, createRoadRibbon(feature.loadGeometry(), units, width, deckHeight));
      } else if (feature.type === 3) {
        for (const geometry of polygonGeometries(feature.loadGeometry(), units)) {
          geometry.translate(0, deckHeight, 0);
          addBucket(roadBuckets, bucket, geometry);
        }
      }
    }
  }

  const waterways = vectorTile.layers.waterway;
  if (waterways) {
    for (let i = 0; i < waterways.length; i += 1) {
      const feature = waterways.feature(i);
      if (feature.type !== 2) continue;
      const width = (feature.properties.class === 'river' ? 12 : 5) * localScale;
      const geometry = createRoadRibbon(feature.loadGeometry(), unitsForLayer(waterways), width, 0.2);
      if (geometry) addBucket(waterBuckets, 'water', geometry);
    }
  }

  mergeColorBuckets(group, landBuckets, LAND_PALETTE, flatMode ? materials.flat.land : materials.land, flatMode ? 0 : 0.04, 1, flatMode ? 'flat-land' : 'land');
  mergeBuckets(group, waterBuckets, new Map([['water', flatMode ? materials.flat.water : materials.water]]), flatMode ? 0 : 0.05, 2, flatMode ? 'flat-water' : 'water');
  mergeColorBuckets(group, buildings, buildingColors, flatMode ? materials.flat.building : materials.building, 0, 3, flatMode ? 'flat-building' : 'building');
  mergeColorBuckets(group, roadBuckets, ROAD_PALETTE, flatMode ? materials.flat.road : materials.road, 0, 4, flatMode ? 'flat-road' : 'road');
  group.userData.buildingBounds = new Float32Array(buildingBounds);

  return group;
}


function serializeTileGroup(group: THREE.Group): ConvertedTileData {
  const transferables: Transferable[] = [];
  const meshes: ConvertedTileMesh[] = group.children.map((object) => {
    const mesh = object as THREE.Mesh;
    const geometry = mesh.geometry;
    if (!geometry.boundingSphere) geometry.computeBoundingSphere();
    const attributes: Record<string, { array: TileNumericArray; itemSize: number; normalized: boolean }> = {};
    for (const [name, attribute] of Object.entries(geometry.attributes) as [string, THREE.BufferAttribute][]) {
      attributes[name] = {
        array: attribute.array as TileNumericArray,
        itemSize: attribute.itemSize,
        normalized: attribute.normalized,
      };
      transferables.push(attribute.array.buffer as ArrayBuffer);
    }

    let index: { array: Uint16Array | Uint32Array } | null = null;
    if (geometry.index) {
      index = { array: geometry.index.array as Uint16Array | Uint32Array };
      transferables.push(geometry.index.array.buffer as ArrayBuffer);
    }

    const sphere = geometry.boundingSphere;
    return {
      attributes,
      index,
      bounds: { center: [sphere.center.x, sphere.center.y, sphere.center.z], radius: sphere.radius },
      materialKey: mesh.userData.materialKey,
      isTerrain: Boolean(mesh.userData.isTerrain),
      renderOrder: mesh.renderOrder,
      baseRenderOrder: mesh.userData.baseRenderOrder ?? mesh.renderOrder,
    };
  });
  const buildingBounds = group.userData.buildingBounds as Float32Array;
  transferables.push(buildingBounds.buffer as ArrayBuffer);
  return { meshes, buildingBounds, transferables };
}

function convertTileInWorker(bytes: ArrayBuffer, descriptor: TileConversionDescriptor): ConvertedTileData {
  const vectorTile = new VectorTile(new PbfReader(new Uint8Array(bytes)));
  return serializeTileGroup(buildTile(vectorTile, descriptor));
}


export interface TileCoordinate { x: number; y: number; z: number }
export interface DownloadedTile extends TileCoordinate { bytes: Uint8Array }
export interface ConvertedTileScene { group: THREE.Group; buildingBounds: Float32Array }

interface TilePipelineEvents {
  workerReady: () => void;
  downloadStarted: (tile: TileCoordinate) => void;
  downloaded: (tile: TileCoordinate) => void;
  convertStarted: (tile: TileCoordinate) => void;
  converted: (tile: TileCoordinate) => void;
  error: (detail: { stage: 'download' | 'convert' | 'worker'; tile?: TileCoordinate; error: Error }) => void;
}
interface WorkerRequest {
  type: 'convert';
  id: number;
  bytes: ArrayBuffer;
  descriptor: TileConversionDescriptor;
}
interface WorkerResponse {
  type: 'ready' | 'converted' | 'error';
  id?: number;
  meshes?: ConvertedTileMesh[];
  buildingBounds?: Float32Array;
  error?: string;
}
interface WorkerScope {
  addEventListener(type: 'message', listener: (event: MessageEvent<WorkerRequest>) => void): void;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}
interface ConversionJob {
  tile: TileCoordinate;
  resolve: (value: ConvertedTileScene) => void;
  reject: (error: Error) => void;
}

type EventEmitterConstructor = new () => TypedEmitterInstance<TilePipelineEvents>;
const TypedEmitterConstructor = (TypedEmitterModule as unknown as { TypedEmitter: EventEmitterConstructor }).TypedEmitter;

/** MVT fetch/decode/scene-conversion pipeline with observable lifecycle hooks. */
export class TilePipeline {
  private tileTemplate: string | null = null;
  private maxZoom = 14;
  private workerInstance: Worker | null = null;
  private workerInitPromise: Promise<void> | null = null;
  private nextJobId = 1;
  private readonly jobs = new Map<number, ConversionJob>();
  private readonly events: TypedEmitterInstance<TilePipelineEvents> = new TypedEmitterConstructor();

  readonly worker = {
    init: (): Promise<void> => this.initWorker(),
    terminate: (): void => this.terminateWorker(),
  };

  configure(tileTemplate: string, maxZoom: number): void {
    this.tileTemplate = tileTemplate;
    this.maxZoom = Math.min(14, Math.max(0, Math.floor(maxZoom)));
  }

  on<K extends keyof TilePipelineEvents>(event: K, listener: TilePipelineEvents[K]): () => void {
    this.events.on(event, listener);
    return () => { this.events.off(event, listener); };
  }

  async download(x: number, y: number, z: number): Promise<DownloadedTile> {
    if (!this.tileTemplate) throw new Error('Tile pipeline is not configured');
    if (![x, y, z].every(Number.isFinite)) throw new TypeError('Tile x, y and z must be finite numbers');
    const zoom = Math.min(this.maxZoom, Math.max(0, Math.floor(z)));
    const count = 2 ** zoom;
    const tileX = ((Math.floor(x) % count) + count) % count;
    const tileY = Math.floor(y);
    const coordinate = { x: tileX, y: tileY, z: zoom };
    if (tileY < 0 || tileY >= count) throw new RangeError(`Tile y=${tileY} is outside zoom ${zoom}`);
    const url = this.tileTemplate.replace('{z}', String(zoom)).replace('{x}', String(tileX)).replace('{y}', String(tileY));

    this.emit('downloadStarted', coordinate);
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status} for tile ${zoom}/${tileX}/${tileY}`);
      const tile: DownloadedTile = { ...coordinate, bytes: new Uint8Array(await response.arrayBuffer()) };
      this.emit('downloaded', coordinate);
      return tile;
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      this.emit('error', { stage: 'download', tile: coordinate, error });
      throw error;
    }
  }

  async convert(tile: DownloadedTile, descriptor: TileConversionDescriptor): Promise<ConvertedTileScene> {
    await this.initWorker();
    if (!this.workerInstance) throw new Error('Tile conversion worker is unavailable');
    const id = this.nextJobId++;
    const coordinate = { x: tile.x, y: tile.y, z: tile.z };
    this.emit('convertStarted', coordinate);

    return new Promise<ConvertedTileScene>((resolve, reject) => {
      this.jobs.set(id, { tile: coordinate, resolve, reject });
      try {
        const buffer = tile.bytes.buffer as ArrayBuffer;
        this.workerInstance!.postMessage({
          type: 'convert',
          id,
          bytes: buffer,
          descriptor,
        } satisfies WorkerRequest, [buffer]);
      } catch (cause) {
        this.jobs.delete(id);
        const error = cause instanceof Error ? cause : new Error(String(cause));
        this.emit('error', { stage: 'convert', tile: coordinate, error });
        reject(error);
      }
    });
  }

  private initWorker(): Promise<void> {
    if (this.workerInitPromise) return this.workerInitPromise;
    this.workerInitPromise = new Promise<void>((resolve, reject) => {
      const worker = new Worker(new URL('./tiles.ts', import.meta.url), { type: 'module' });
      this.workerInstance = worker;
      let ready = false;

      worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
        const response = event.data;
        if (response.type === 'ready') {
          ready = true;
          this.emit('workerReady');
          resolve();
          return;
        }
        if (response.id === undefined) return;
        const job = this.jobs.get(response.id);
        if (!job) return;
        this.jobs.delete(response.id);
        if (response.type === 'error' || !response.meshes || !response.buildingBounds) {
          const error = new Error(response.error ?? 'Tile conversion failed');
          this.emit('error', { stage: 'convert', tile: job.tile, error });
          job.reject(error);
          return;
        }
        try {
          const sceneTile = {
            group: this.createGroup(response.meshes),
            buildingBounds: response.buildingBounds,
          };
          this.emit('converted', job.tile);
          job.resolve(sceneTile);
        } catch (cause) {
          const error = cause instanceof Error ? cause : new Error(String(cause));
          this.emit('error', { stage: 'convert', tile: job.tile, error });
          job.reject(error);
        }
      });

      worker.addEventListener('error', (event: ErrorEvent) => {
        const error = new Error(event.message || 'Tile worker failed');
        this.emit('error', { stage: 'worker', error });
        for (const job of this.jobs.values()) job.reject(error);
        this.jobs.clear();
        if (!ready) reject(error);
      });
    });
    return this.workerInitPromise;
  }

  private createGroup(meshes: ConvertedTileMesh[]): THREE.Group {
    const group = new THREE.Group();
    const materialByKey: Record<string, THREE.Material> = {
      ground: materials.ground,
      'flat-ground': materials.flat.ground,
      land: materials.land,
      'flat-land': materials.flat.land,
      water: materials.water,
      'flat-water': materials.flat.water,
      building: materials.building,
      'flat-building': materials.flat.building,
      road: materials.road,
      'flat-road': materials.flat.road,
    };

    for (const data of meshes) {
      const material = materialByKey[data.materialKey];
      if (!material) throw new Error(`Unknown converted tile material: ${data.materialKey}`);
      const geometry = new THREE.BufferGeometry();
      for (const [name, attribute] of Object.entries(data.attributes)) {
        geometry.setAttribute(name, new THREE.BufferAttribute(attribute.array, attribute.itemSize, attribute.normalized));
      }
      if (data.index) geometry.setIndex(new THREE.BufferAttribute(data.index.array, 1));
      geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(...data.bounds.center), data.bounds.radius);
      const mesh = new THREE.Mesh(geometry, material);
      mesh.renderOrder = data.renderOrder;
      mesh.userData.baseRenderOrder = data.baseRenderOrder;
      mesh.userData.materialKey = data.materialKey;
      mesh.userData.isTerrain = data.isTerrain;
      mesh.frustumCulled = true;
      group.add(mesh);
    }
    return group;
  }

  private terminateWorker(): void {
    this.workerInstance?.terminate();
    this.workerInstance = null;
    this.workerInitPromise = null;
    const error = new Error('Tile worker terminated');
    for (const job of this.jobs.values()) job.reject(error);
    this.jobs.clear();
  }

  private emit<K extends keyof TilePipelineEvents>(event: K, ...args: Parameters<TilePipelineEvents[K]>): void {
    this.events.emit(event, ...args);
  }
}

export const tiles = new TilePipeline();

function installTileWorkerProtocol(): void {
  const scope = self as unknown as WorkerScope;
  scope.addEventListener('message', (event) => {
    const request = event.data;
    if (request.type !== 'convert') return;
    try {
      const result = convertTileInWorker(request.bytes, request.descriptor);
      scope.postMessage({
        type: 'converted',
        id: request.id,
        meshes: result.meshes,
        buildingBounds: result.buildingBounds,
      }, result.transferables);
    } catch (cause) {
      scope.postMessage({
        type: 'error',
        id: request.id,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  });
  scope.postMessage({ type: 'ready' });
}

if (typeof document === 'undefined') installTileWorkerProtocol();
