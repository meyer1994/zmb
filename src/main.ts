import * as THREE from 'three';
import { LRUCache } from 'lru-cache';
import { CameraController, DEFAULT_CAMERA_DISTANCE, type TileCoordinate } from './camera.ts';
import { tiles, type DecodedTileData } from './tiles.ts';
import './style.css';

const TILE_STREAM_CONFIG = { maxConcurrentDownloads: 6, maxCacheSize: 169 };
const MIN_BUILDING_ZOOM = 13;
const cities = {
  'san-francisco': { lng: -122.405, lat: 37.789 },
  lisbon: { lng: -9.1393, lat: 38.7223 },
  tokyo: { lng: 139.7671, lat: 35.6812 },
};
type CityKey = keyof typeof cities;
interface TileDescriptor extends TileCoordinate { key: string }
interface TileRecord extends TileCoordinate {
  group: THREE.Group;
  buildingMesh: THREE.Mesh | null;
  buildingVertexRanges: Uint32Array;
  buildingFaceRanges: Uint32Array;
}

const worldElement = document.querySelector<HTMLElement>('#world')!;
const statusElement = document.querySelector<HTMLElement>('#world-status')!;
const tileCountElement = document.querySelector<HTMLElement>('#tile-count')!;
const coordinatesElement = document.querySelector<HTMLElement>('#coordinates')!;
const cityButtons = [...document.querySelectorAll<HTMLButtonElement>('.location-chip')];

const scene = new THREE.Scene();
scene.background = new THREE.Color('#dce3d5');
scene.fog = new THREE.Fog('#dce3d5', 275, 1320);
const camera = new THREE.PerspectiveCamera(38, window.innerWidth / window.innerHeight, 0.1, 5000);
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.1;
worldElement.appendChild(renderer.domElement);
const cameraController = new CameraController(camera, renderer.domElement);

scene.add(new THREE.HemisphereLight('#fff8e8', '#718064', 2));
const sunlight = new THREE.DirectionalLight('#fff3dc', 2.2);
sunlight.position.set(-120, 240, -150);
scene.add(sunlight);

const floorBaseColor = '#aeb99a';
const grassColor = '#668c52';
const parkColor = '#87a968';
const waterColor = '#5791ad';
const bridgeColor = '#66696b';
const streetColor = '#777b78';
const pathColor = '#c5b58f';
const buildingMaterial = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.92, vertexColors: true, flatShading: true });
const tileRoot = new THREE.Group();
scene.add(tileRoot);
const hoverRaycaster = new THREE.Raycaster();
const hoverPointer = new THREE.Vector2();
const hoverColor = new THREE.Color('#ffd54f');
let hoveredBuilding: { tileKey: string; index: number; originalColors: Float32Array } | null = null;

const tileCache = new LRUCache<string, TileRecord>({
  max: TILE_STREAM_CONFIG.maxCacheSize,
  dispose: (tile) => {
    if (hoveredBuilding?.tileKey === tileKey(tile)) {
      hoveredBuilding = null;
      renderer.domElement.classList.remove('is-building-hovered');
    }
    tileRoot.remove(tile.group);
    disposeTile(tile.group);
  },
});
const inflight = new Set<string>();
const queue: TileDescriptor[] = [];
let desiredKeys = new Set<string>();
let activeDownloads = 0;
let sourceZoom = 14;
let sourceMaxZoom = 14;
let lastStreamKey = '';
let tileTemplate = '';

function tileKey(tile: TileCoordinate): string { return `${tile.z}/${tile.x}/${tile.y}`; }

function updateSourceZoom(): void {
  const minimumZoom = Math.min(MIN_BUILDING_ZOOM, sourceMaxZoom);
  const visibleSpan = 2 * cameraController.cameraDistance * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  let nextZoom = sourceZoom;
  while (nextZoom > minimumZoom && visibleSpan > cameraController.tileSpan(nextZoom) * 2.8) nextZoom -= 1;
  while (nextZoom < sourceMaxZoom && visibleSpan < cameraController.tileSpan(nextZoom + 1) * 1.15) nextZoom += 1;
  nextZoom = THREE.MathUtils.clamp(nextZoom, minimumZoom, sourceMaxZoom);
  if (nextZoom !== sourceZoom) {
    sourceZoom = nextZoom;
    lastStreamKey = '';
  }
}

function updateReadout(): void {
  const { lng, lat } = cameraController.coordinates();
  const latHemisphere = lat >= 0 ? 'N' : 'S';
  const lonHemisphere = lng >= 0 ? 'E' : 'W';
  coordinatesElement.textContent = `${Math.abs(lat).toFixed(4)}° ${latHemisphere} / ${Math.abs(lng).toFixed(4)}° ${lonHemisphere}`;
}

function updateWantedTiles(force = false): void {
  if (!tileTemplate) return;
  updateSourceZoom();
  const center = cameraController.worldToTile(sourceZoom);
  const distanceInTiles = cameraController.cameraDistance / cameraController.tileSpan(sourceZoom);
  const radius = THREE.MathUtils.clamp(Math.ceil(distanceInTiles * 0.65) + 1, 2, 6);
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
  updateTileVisibility();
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

function paintFloorPolygons(
  context: CanvasRenderingContext2D,
  data: DecodedTileData['grass'],
  span: number,
  resolution: number,
  color: string,
): void {
  context.fillStyle = color;
  for (const polygon of data.polygons) {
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

function makeFloorTexture(decoded: DecodedTileData, span: number): THREE.CanvasTexture {
  const resolution = 512;
  const canvas = document.createElement('canvas');
  canvas.width = resolution;
  canvas.height = resolution;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Could not create tile floor canvas');
  context.fillStyle = floorBaseColor;
  context.fillRect(0, 0, resolution, resolution);
  paintFloorPolygons(context, decoded.grass, span, resolution, grassColor);
  paintFloorPolygons(context, decoded.parks, span, resolution, parkColor);
  paintFloorPolygons(context, decoded.water, span, resolution, waterColor);
  paintFloorPolygons(context, decoded.streets, span, resolution, streetColor);
  paintFloorPolygons(context, decoded.paths, span, resolution, pathColor);
  paintFloorPolygons(context, decoded.bridges, span, resolution, bridgeColor);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  return texture;
}

function makeTileGroup(decoded: DecodedTileData, zoom: number): THREE.Group {
  const group = new THREE.Group();
  const span = cameraController.tileSpan(zoom);
  const groundGeometry = new THREE.PlaneGeometry(span * 0.998, span * 0.998);
  groundGeometry.rotateX(-Math.PI / 2);
  const floorTexture = makeFloorTexture(decoded, span);
  const groundMaterial = new THREE.MeshStandardMaterial({ map: floorTexture, roughness: 1 });
  const ground = new THREE.Mesh(groundGeometry, groundMaterial);
  ground.position.set(span / 2, -0.02, span / 2);
  ground.userData.ownsMaterial = true;
  group.userData.ground = ground;
  group.add(ground);

  if (decoded.buildings.positions.length) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(decoded.buildings.positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(decoded.buildings.colors, 3));
    geometry.setIndex(new THREE.BufferAttribute(decoded.buildings.indices, 1));
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    const buildings = new THREE.Mesh(geometry, buildingMaterial);
    group.userData.buildings = buildings;
    group.userData.buildingMesh = buildings;
    group.add(buildings);
  }

  return group;
}

function disposeTile(group: THREE.Group): void {
  group.traverse((object) => {
    if (object instanceof THREE.Mesh) {
      object.geometry.dispose();
      if (object.userData.ownsMaterial) {
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        for (const material of materials) {
          material.map?.dispose();
          material.dispose();
        }
      }
    }
  });
}

function findBuildingIndex(faceRanges: Uint32Array, faceIndex: number): number {
  let low = 0;
  let high = faceRanges.length / 2 - 1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    const start = faceRanges[middle * 2];
    const end = faceRanges[middle * 2 + 1];
    if (faceIndex < start) high = middle - 1;
    else if (faceIndex >= end) low = middle + 1;
    else return middle;
  }
  return -1;
}

function clearBuildingHover(): void {
  if (!hoveredBuilding) return;
  const tile = tileCache.get(hoveredBuilding.tileKey);
  const mesh = tile?.buildingMesh;
  if (tile && mesh) {
    const start = tile.buildingVertexRanges[hoveredBuilding.index * 2];
    const end = tile.buildingVertexRanges[hoveredBuilding.index * 2 + 1];
    const colors = mesh.geometry.getAttribute('color') as THREE.BufferAttribute;
    for (let vertex = start; vertex < end; vertex += 1) {
      const offset = (vertex - start) * 3;
      colors.setXYZ(vertex, hoveredBuilding.originalColors[offset], hoveredBuilding.originalColors[offset + 1], hoveredBuilding.originalColors[offset + 2]);
    }
    colors.needsUpdate = true;
  }
  hoveredBuilding = null;
  renderer.domElement.classList.remove('is-building-hovered');
}

function setBuildingHover(tileKeyValue: string, buildingIndex: number): void {
  if (hoveredBuilding?.tileKey === tileKeyValue && hoveredBuilding.index === buildingIndex) return;
  clearBuildingHover();
  const tile = tileCache.get(tileKeyValue);
  const mesh = tile?.buildingMesh;
  if (!tile || !mesh) return;
  const start = tile.buildingVertexRanges[buildingIndex * 2];
  const end = tile.buildingVertexRanges[buildingIndex * 2 + 1];
  if (end <= start) return;
  const colors = mesh.geometry.getAttribute('color') as THREE.BufferAttribute;
  const originalColors = new Float32Array((end - start) * 3);
  for (let vertex = start; vertex < end; vertex += 1) {
    const offset = (vertex - start) * 3;
    originalColors[offset] = colors.getX(vertex);
    originalColors[offset + 1] = colors.getY(vertex);
    originalColors[offset + 2] = colors.getZ(vertex);
    colors.setXYZ(vertex, hoverColor.r, hoverColor.g, hoverColor.b);
  }
  colors.needsUpdate = true;
  hoveredBuilding = { tileKey: tileKeyValue, index: buildingIndex, originalColors };
  renderer.domElement.classList.add('is-building-hovered');
}

function updateBuildingHover(event: PointerEvent): void {
  if (event.buttons) return;
  const rect = renderer.domElement.getBoundingClientRect();
  hoverPointer.set(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
  camera.updateMatrixWorld(true);
  scene.updateMatrixWorld(true);
  hoverRaycaster.setFromCamera(hoverPointer, camera);
  const meshes = [...tileCache.values()]
    .filter((tile) => tile.group.visible && tile.buildingMesh?.visible)
    .map((tile) => tile.buildingMesh!);
  const hit = hoverRaycaster.intersectObjects(meshes, false)[0];
  if (!hit || hit.faceIndex === undefined) {
    clearBuildingHover();
    return;
  }
  const key = hit.object.userData.tileKey as string | undefined;
  const tile = key ? tileCache.get(key) : undefined;
  if (!key || !tile) {
    clearBuildingHover();
    return;
  }
  const buildingIndex = findBuildingIndex(tile.buildingFaceRanges, hit.faceIndex);
  if (buildingIndex < 0) clearBuildingHover();
  else setBuildingHover(key, buildingIndex);
}

function removeTile(key: string): void {
  tileCache.delete(key);
}

function evictTiles(): void {
  const center = cameraController.worldToTile(sourceZoom);
  const keepRadius = THREE.MathUtils.clamp(Math.ceil((cameraController.cameraDistance / cameraController.tileSpan(sourceZoom)) * 0.65) + 2, 3, 7);
  const complete = desiredKeys.size > 0 && [...desiredKeys].every((key) => tileCache.has(key));
  for (const [key, tile] of [...tileCache.entries()]) {
    if (complete) {
      if (!desiredKeys.has(key)) removeTile(key);
      continue;
    }
    // Keep nearby old-zoom/panned tiles as a temporary visual fallback while
    // requested tiles arrive. Express every tile center at the active zoom.
    const scale = 2 ** (sourceZoom - tile.z);
    const tileX = (tile.x + 0.5) * scale;
    const tileY = (tile.y + 0.5) * scale;
    if (Math.abs(tileX - (center.x + 0.5)) > keepRadius + 1 || Math.abs(tileY - (center.y + 0.5)) > keepRadius + 1) {
      removeTile(key);
    }
  }
}

function updateTileVisibility(): void {
  let loadedCount = 0;
  for (const key of desiredKeys) {
    if (tileCache.get(key)) loadedCount += 1;
  }
  const complete = desiredKeys.size > 0 && loadedCount === desiredKeys.size;
  const hasNewZoomTile = loadedCount > 0;
  const hasFallbackZoom = [...tileCache.values()].some((tile) => tile.z !== sourceZoom);

  for (const [key, tile] of tileCache) {
    const desired = tile.z === sourceZoom && desiredKeys.has(key);
    tile.group.visible = desired || !complete;
    const buildings = tile.group.userData.buildings as THREE.Mesh | undefined;
    if (buildings) buildings.visible = tile.z === sourceZoom || !hasNewZoomTile;
    const ground = tile.group.userData.ground as THREE.Mesh | undefined;
    if (ground) ground.position.y = desired && hasFallbackZoom && !complete ? -0.018 : -0.02;
  }
}

function setStatus(): void {
  let loaded = 0;
  for (const key of desiredKeys) if (tileCache.has(key)) loaded += 1;
  tileCountElement.textContent = String(loaded).padStart(2, '0');
  document.querySelector('.connection-dot')?.classList.toggle('is-online', loaded > 0);
  statusElement.textContent = loaded < desiredKeys.size
    ? `LOADING MAP · ${loaded}/${desiredKeys.size}`
    : `MAP ONLINE · Z${sourceZoom}`;
}

function pumpQueue(): void {
  while (activeDownloads < TILE_STREAM_CONFIG.maxConcurrentDownloads && queue.length) {
    const descriptor = queue.shift()!;
    if (!desiredKeys.has(descriptor.key) || inflight.has(descriptor.key) || tileCache.has(descriptor.key)) continue;
    inflight.add(descriptor.key);
    activeDownloads += 1;
    void loadTile(descriptor).catch((error: unknown) => {
      console.warn(`Could not load map tile ${descriptor.key}`, error);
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
  const group = makeTileGroup(decoded, tile.z);
  group.position.copy(cameraController.tilePosition(tile));
  tileRoot.add(group);
  const buildingMesh = group.userData.buildingMesh as THREE.Mesh | undefined;
  if (buildingMesh) buildingMesh.userData.tileKey = tile.key;
  tileCache.set(tile.key, {
    ...tile,
    group,
    buildingMesh: buildingMesh ?? null,
    buildingVertexRanges: decoded.buildings.vertexRanges,
    buildingFaceRanges: decoded.buildings.faceRanges,
  });
  updateTileVisibility();
  evictTiles();
  setStatus();
}

function setCity(key: CityKey): void {
  const city = cities[key];
  cameraController.setCenter(city.lng, city.lat);
  cameraController.setDistance(DEFAULT_CAMERA_DISTANCE);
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

renderer.domElement.addEventListener('pointermove', updateBuildingHover);
renderer.domElement.addEventListener('pointerleave', clearBuildingHover);
renderer.domElement.addEventListener('pointerdown', clearBuildingHover);

cameraController.on('change', () => {
  updateReadout();
  updateWantedTiles();
});

window.addEventListener('resize', () => {
  cameraController.resize(window.innerWidth, window.innerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
  renderer.setSize(window.innerWidth, window.innerHeight);
  lastStreamKey = '';
  updateWantedTiles(true);
});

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
  updateWantedTiles(true);
}

function animate(now: number): void {
  requestAnimationFrame(animate);
  const dt = Math.min((now - previousFrame) / 1000, 0.05);
  previousFrame = now;
  cameraController.update(dt);
  if (scene.fog instanceof THREE.Fog) {
    scene.fog.near = cameraController.cameraDistance * 5;
    scene.fog.far = cameraController.cameraDistance * 24;
  }
  for (const tile of tileCache.values()) {
    tile.group.position.copy(cameraController.tilePosition(tile));
  }
  renderer.render(scene, camera);
}

setCity('san-francisco');
let previousFrame = performance.now();
requestAnimationFrame(animate);
void initializeTiles().catch((error: unknown) => {
  console.error('Could not initialize OpenFreeMap map tiles:', error);
  statusElement.textContent = 'TILE SOURCE UNAVAILABLE';
});
