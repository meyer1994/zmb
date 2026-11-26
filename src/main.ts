import * as LJS from 'littlejsengine';
import { CameraController, type TileCoordinate } from './camera.ts';
import { tiles, type FloorGeometryData } from './tiles.ts';
import './style.css';

const TILE_STREAM_CONFIG = { maxConcurrentDownloads: 6, maxCacheSize: 169 };
const cities = {
  'san-francisco': { lng: -122.405, lat: 37.789 },
  lisbon: { lng: -9.1393, lat: 38.7223 },
  tokyo: { lng: 139.7671, lat: 35.6812 },
};
type CityKey = keyof typeof cities;
interface TileDescriptor extends TileCoordinate { key: string }
interface TileRecord extends TileCoordinate {
  buildings: Float32Array;
  grass: LJS.Mesh | null;
  water: LJS.Mesh | null;
  lastUsed: number;
}

const worldElement = document.querySelector<HTMLElement>('#world')!;
const statusElement = document.querySelector<HTMLElement>('#world-status')!;
const tileCountElement = document.querySelector<HTMLElement>('#tile-count')!;
const coordinatesElement = document.querySelector<HTMLElement>('#coordinates')!;
const cityButtons = [...document.querySelectorAll<HTMLButtonElement>('.location-chip')];
const grassColor = LJS.rgb(0.40, 0.55, 0.32);
const waterColor = LJS.rgb(0.34, 0.57, 0.68);
const camera = new CameraController();
const tileCache = new Map<string, TileRecord>();
const inflight = new Set<string>();
const queue: TileDescriptor[] = [];
let desiredKeys = new Set<string>();
let activeDownloads = 0;
let sourceZoom = 14;
let sourceMaxZoom = 14;
let lastStreamKey = '';
let tileTemplate = '';

function tileKey(tile: TileCoordinate): string { return `${tile.z}/${tile.x}/${tile.y}`; }

function updateReadout(): void {
  const { lng, lat } = camera.coordinates();
  const latHemisphere = lat >= 0 ? 'N' : 'S';
  const lonHemisphere = lng >= 0 ? 'E' : 'W';
  coordinatesElement.textContent = `${Math.abs(lat).toFixed(4)}° ${latHemisphere} / ${Math.abs(lng).toFixed(4)}° ${lonHemisphere}`;
}

function updateWantedTiles(force = false): void {
  if (!tileTemplate) return;
  // Keep the source at its highest advertised detail; only widen the tile buffer as we zoom out.
  const center = camera.worldToTile(sourceZoom);
  const distanceInTiles = camera.cameraDistance / camera.tileSpan(sourceZoom);
  const radius = LJS.clamp(Math.ceil(distanceInTiles * 0.65) + 1, 2, 6);
  const streamKey = `${sourceZoom}/${center.x}/${center.y}/${radius}`;
  if (!force && streamKey === lastStreamKey) return;
  lastStreamKey = streamKey;

  const count = 2 ** sourceZoom;
  const wanted = new Map<string, TileDescriptor>();
  for (let y = Math.max(0, center.y - radius); y <= Math.min(count - 1, center.y + radius); y += 1) {
    for (let x = center.x - radius; x <= center.x + radius; x += 1) {
      const tile = { x, y, z: sourceZoom };
      wanted.set(tileKey(tile), { ...tile, key: tileKey(tile) });
    }
  }
  desiredKeys = new Set(wanted.keys());
  for (let index = queue.length - 1; index >= 0; index -= 1) {
    if (!desiredKeys.has(queue[index].key)) queue.splice(index, 1);
  }
  for (const descriptor of wanted.values()) {
    if (!tileCache.has(descriptor.key) && !inflight.has(descriptor.key) && !queue.some((item) => item.key === descriptor.key)) queue.push(descriptor);
  }
  evictTiles();
  setStatus();
  pumpQueue();
}

function evictTiles(): void {
  const center = camera.worldToTile(sourceZoom);
  const keepRadius = LJS.clamp(Math.ceil((camera.cameraDistance / camera.tileSpan(sourceZoom)) * 0.65) + 2, 3, 7);
  for (const [key, tile] of tileCache) {
    if (tile.z !== sourceZoom || Math.abs(tile.x - center.x) > keepRadius || Math.abs(tile.y - center.y) > keepRadius) tileCache.delete(key);
  }
  if (tileCache.size > TILE_STREAM_CONFIG.maxCacheSize) {
    const oldest = [...tileCache.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    while (tileCache.size > TILE_STREAM_CONFIG.maxCacheSize && oldest.length) tileCache.delete(oldest.shift()![0]);
  }
}

function setStatus(): void {
  let loaded = 0;
  for (const key of desiredKeys) if (tileCache.has(key)) loaded += 1;
  tileCountElement.textContent = String(loaded).padStart(2, '0');
  document.querySelector('.connection-dot')?.classList.toggle('is-online', loaded > 0);
  statusElement.textContent = loaded < desiredKeys.size
    ? `LOADING BUILDINGS · ${loaded}/${desiredKeys.size}`
    : `BUILDINGS ONLINE · Z${sourceZoom}`;
}

function pumpQueue(): void {
  while (activeDownloads < TILE_STREAM_CONFIG.maxConcurrentDownloads && queue.length) {
    const descriptor = queue.shift()!;
    if (!desiredKeys.has(descriptor.key) || inflight.has(descriptor.key) || tileCache.has(descriptor.key)) continue;
    inflight.add(descriptor.key);
    activeDownloads += 1;
    void loadTile(descriptor).catch((error: unknown) => {
      console.warn(`Could not load building tile ${descriptor.key}`, error);
    }).finally(() => {
      inflight.delete(descriptor.key);
      activeDownloads -= 1;
      setStatus();
      pumpQueue();
    });
  }
}

async function loadTile(tile: TileDescriptor): Promise<void> {
  const bytes = await tiles.download(tile);
  if (!desiredKeys.has(tile.key)) return;
  const decoded = tiles.decode(bytes, tile);
  if (!desiredKeys.has(tile.key)) return;
  tileCache.set(tile.key, {
    ...tile,
    buildings: decoded.buildings,
    grass: makeFloorMesh(decoded.grass),
    water: makeFloorMesh(decoded.water),
    lastUsed: performance.now(),
  });
  evictTiles();
  setStatus();
}

function makeFloorMesh(data: FloorGeometryData): LJS.Mesh | null {
  if (!data.indices.length) return null;
  const mesh = new LJS.Mesh();
  const points: LJS.Vector3[] = [];
  const normals: LJS.Vector3[] = [];
  for (let index = 0; index < data.vertices.length; index += 2) {
    points.push(LJS.vec3(data.vertices[index], 0, data.vertices[index + 1]));
    normals.push(LJS.vec3(0, 1, 0));
  }
  mesh.addTriangles(points, Array.from(data.indices), normals);
  mesh.doubleSided = true;
  return mesh;
}

function drawWorld(): void {
  for (const tile of tileCache.values()) {
    if (!desiredKeys.has(tileKey(tile))) continue;
    const origin = camera.tilePosition(tile);
    const span = camera.tileSpan(tile.z);
    LJS.render3D.drawBox(
      LJS.vec3(origin.x + span / 2, -0.05, origin.z + span / 2),
      LJS.vec3(span * 0.998, 0.1, span * 0.998),
      LJS.rgb(0.66, 0.70, 0.61),
    );

    if (tile.grass) {
      LJS.render3D.drawMesh(tile.grass, LJS.vec3(origin.x, 0.012, origin.z), undefined, grassColor);
    }
    if (tile.water) {
      LJS.render3D.drawMesh(tile.water, LJS.vec3(origin.x, 0.024, origin.z), undefined, waterColor);
    }

    for (let offset = 0; offset < tile.buildings.length; offset += 6) {
      const x = tile.buildings[offset];
      const z = tile.buildings[offset + 1];
      const width = tile.buildings[offset + 2];
      const depth = tile.buildings[offset + 3];
      const base = tile.buildings[offset + 4];
      const height = tile.buildings[offset + 5];
      const heightFactor = LJS.clamp(height / 6, 0, 1);
      const color = LJS.hsl(0.57, 0.16, 0.74 - heightFactor * 0.24);
      LJS.render3D.drawBox(
        LJS.vec3(origin.x + x, base + height / 2, origin.z + z),
        LJS.vec3(width, height, depth),
        color,
      );
    }
  }
}

function setCity(key: CityKey): void {
  const city = cities[key];
  camera.setCenter(city.lng, city.lat);
  camera.setDistance(55);
  cityButtons.forEach((button) => {
    const selected = button.dataset.location === key;
    button.classList.toggle('is-active', selected);
    if (selected) button.setAttribute('aria-current', 'location');
    else button.removeAttribute('aria-current');
  });
  lastStreamKey = '';
  updateReadout();
  updateWantedTiles(true);
}

cityButtons.forEach((button) => button.addEventListener('click', () => {
  if (button.dataset.location && button.dataset.location in cities) setCity(button.dataset.location as CityKey);
}));

async function initializeTiles(): Promise<void> {
  statusElement.textContent = 'CONNECTING TO OPENFREEMAP';
  const styleResponse = await fetch('https://tiles.openfreemap.org/styles/liberty');
  if (!styleResponse.ok) throw new Error(`Style request failed (${styleResponse.status})`);
  const style = await styleResponse.json();
  const sources = Object.values(style.sources as Record<string, { type?: string; url?: string }>);
  const vectorSource = sources.find((source) => source.type === 'vector' && source.url);
  if (!vectorSource?.url) throw new Error('No vector tile source found');
  const metadataResponse = await fetch(vectorSource.url);
  if (!metadataResponse.ok) throw new Error(`Tile metadata request failed (${metadataResponse.status})`);
  const metadata = await metadataResponse.json();
  if (!metadata.tiles?.length) throw new Error('No vector tile URLs found');
  tileTemplate = metadata.tiles[0];
  const advertisedMaxZoom = Number(metadata.maxzoom ?? 14);
  sourceMaxZoom = Math.min(14, Math.max(0, Number.isFinite(advertisedMaxZoom) ? Math.floor(advertisedMaxZoom) : 14));
  sourceZoom = sourceMaxZoom;
  tiles.configure(tileTemplate);
  statusElement.textContent = 'STREAMING BUILDINGS';
  updateWantedTiles(true);
}

function gameInit(): void {
  new LJS.Render3DPlugin();
  const clearColor = LJS.rgb(0.86, 0.89, 0.84);
  LJS.setCanvasClearColor(clearColor);
  LJS.render3D.ambientColor = LJS.rgb(0.78, 0.80, 0.72);
  LJS.render3D.sunColor = LJS.rgb(1, 0.96, 0.86);
  LJS.render3D.sunDirection = LJS.vec3(-0.4, 1, -0.55);
  LJS.render3D.fogColor = clearColor;
  LJS.render3D.onRenderOpaque = drawWorld;
  void initializeTiles().catch((error: unknown) => {
    console.error('Could not initialize OpenFreeMap buildings:', error);
    statusElement.textContent = 'TILE SOURCE UNAVAILABLE';
  });
}

function gameUpdate(): void {
  camera.update();
  updateWantedTiles();
  updateReadout();
}

function gameRender(): void {}
function gameUpdatePost(): void {}
function gameRenderPost(): void {}

setCity('san-francisco');
void LJS.engineInit(gameInit, gameUpdate, gameUpdatePost, gameRender, gameRenderPost, [], worldElement);
