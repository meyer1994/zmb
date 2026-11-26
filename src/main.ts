import * as THREE from 'three';
import { PedestrianSimulation } from './game.ts';
import { tiles } from './tiles.ts';
import './style.css';

interface TileCoordinate {
  rawX: number;
  tileY: number;
  tileZoom: number;
}

interface TileDescriptor extends TileCoordinate {
  urlX: number;
  key: string;
}

interface TileRecord extends TileCoordinate {
  group: THREE.Group;
  buildingBounds: Float32Array;
}

const STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';
const EARTH_CIRCUMFERENCE = 40075016.68557849;
// Prefetch this many tile rings beyond the camera viewport bounds.
const TILE_STREAM_CONFIG = {
  buffer: { x: 1, y: 1 },
  maxConcurrentDownloads: 6,
};
const MIN_BUILDING_TILE_ZOOM = 14;
const TRACKPAD_PAN_SENSITIVITY = 0.55;
const TRACKPAD_PINCH_SENSITIVITY = 0.0018;
const cities = {
  'san-francisco': { name: 'San Francisco', lng: -122.405, lat: 37.789 },
  lisbon: { name: 'Lisbon', lng: -9.1393, lat: 38.7223 },
  tokyo: { name: 'Tokyo', lng: 139.7671, lat: 35.6812 },
};

const worldElement = document.querySelector('#world');
const statusElement = document.querySelector('#world-status');
const statusDotElement = document.querySelector('.connection-dot');
const tileCountElement = document.querySelector('#tile-count');
const coordinatesElement = document.querySelector('#coordinates');
const locationButtons = [...document.querySelectorAll<HTMLButtonElement>('.location-chip')];

const scene = new THREE.Scene();
scene.background = new THREE.Color('#dfe5d4');
scene.fog = new THREE.Fog('#dfe5d4', 9000, 19000);

const camera = new THREE.PerspectiveCamera(38, window.innerWidth / window.innerHeight, 1, 50000);
const dragRaycaster = new THREE.Raycaster();
const dragPointer = new THREE.Vector2();
const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.15;
worldElement.appendChild(renderer.domElement);

scene.add(new THREE.HemisphereLight('#fff8e8', '#6e805e', 2.0));
const sun = new THREE.DirectionalLight('#fff2d8', 2.4);
sun.position.set(-1800, 3200, -2400);
scene.add(sun);
const fill = new THREE.DirectionalLight('#d9e5cb', 0.7);
fill.position.set(2200, 1000, 1400);
scene.add(fill);

const tileRoot = new THREE.Group();
scene.add(tileRoot);
const tileGroups = new Map<string, TileRecord>();
const pendingTiles = new Set<string>();
const queuedTiles: TileDescriptor[] = [];
let desiredTileKeys = new Set<string>();
let desiredTileDescriptors = new Map<string, TileDescriptor>();
let activeTileRequests = 0;
let sourceTileZoom = 14;
let maxSourceTileZoom = 14;
let worldReady = false;
let tileErrorCount = 0;

tiles.on('workerReady', () => {
  if (!worldReady) statusElement.textContent = 'TILE WORKER READY';
});
tiles.on('error', ({ stage, tile, error }) => {
  const address = tile ? ` ${tile.z}/${tile.x}/${tile.y}` : '';
  console.warn(`Tile pipeline ${stage}${address}`, error);
});

const start = cities['san-francisco'];
const cameraTarget = { x: longitudeToWorldX(start.lng), z: latitudeToWorldY(start.lat) };
const pedestrianSimulation = new PedestrianSimulation(scene, cameraTarget.x, cameraTarget.z);
const simulationClock = new THREE.Clock();
const FIXED_ELEVATION = THREE.MathUtils.degToRad(52);
const ROTATION_STEP = Math.PI / 2;
let azimuth = Math.PI / 4;
let cameraDistance = 3100;
let lastTileRange = '';
let dragging: { id: number; groundPoint: { x: number; z: number } | null } | null = null;

function longitudeToWorldX(longitude: number): number {
  return ((longitude + 180) / 360) * EARTH_CIRCUMFERENCE;
}

function latitudeToWorldY(latitude: number): number {
  const clamped = THREE.MathUtils.clamp(latitude, -85.0511, 85.0511);
  const radians = THREE.MathUtils.degToRad(clamped);
  return ((1 - Math.asinh(Math.tan(radians)) / Math.PI) / 2) * EARTH_CIRCUMFERENCE;
}

function worldToLongitude(x: number): number {
  const longitude = (x / EARTH_CIRCUMFERENCE) * 360 - 180;
  return ((longitude + 180) % 360 + 360) % 360 - 180;
}

function worldToLatitude(z: number): number {
  const normalized = THREE.MathUtils.clamp(z / EARTH_CIRCUMFERENCE, 0, 1);
  return THREE.MathUtils.radToDeg(Math.atan(Math.sinh(Math.PI * (1 - 2 * normalized))));
}

function latitudeAtTileY(y: number, zoom: number): number {
  const normalizedY = (y + 0.5) / (2 ** zoom);
  return THREE.MathUtils.radToDeg(Math.atan(Math.sinh(Math.PI * (1 - 2 * normalizedY))));
}

function maximumCameraDistance(): number {
  const minimumZoom = Math.min(MIN_BUILDING_TILE_ZOOM, Math.max(0, maxSourceTileZoom));
  const tileSpan = EARTH_CIRCUMFERENCE / (2 ** minimumZoom);
  const visibleSpanLimit = tileSpan * 1.22;
  return visibleSpanLimit / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
}

function clampCameraDistance(distance: number): number {
  return Math.min(maximumCameraDistance(), Math.max(500, distance));
}

function screenToGround(clientX: number, clientY: number): { x: number; z: number } | null {
  const rect = renderer.domElement.getBoundingClientRect();
  dragPointer.set(
    ((clientX - rect.left) / rect.width) * 2 - 1,
    -((clientY - rect.top) / rect.height) * 2 + 1,
  );
  camera.updateMatrixWorld(true);
  dragRaycaster.setFromCamera(dragPointer, camera);
  const intersection = dragRaycaster.ray.intersectPlane(groundPlane, new THREE.Vector3());
  return intersection ? { x: intersection.x, z: intersection.z } : null;
}

function panMapByPixels(deltaX: number, deltaY: number): void {
  if (deltaX === 0 && deltaY === 0) return;
  const rect = renderer.domElement.getBoundingClientRect();
  const centerX = rect.left + rect.width / 2;
  const centerY = rect.top + rect.height / 2;
  const anchor = screenToGround(centerX, centerY);
  const moved = screenToGround(centerX + deltaX, centerY + deltaY);
  if (!anchor || !moved) return;
  cameraTarget.x += anchor.x - moved.x;
  cameraTarget.z = THREE.MathUtils.clamp(cameraTarget.z + anchor.z - moved.z, 0, EARTH_CIRCUMFERENCE);
  updateCameraAndTiles();
}

function zoomByWheelDelta(deltaY: number, sensitivity = 0.001): void {
  cameraDistance = clampCameraDistance(cameraDistance * Math.exp(deltaY * sensitivity));
  updateCameraAndTiles();
}

function updateCamera(): void {
  const horizontal = Math.cos(FIXED_ELEVATION) * cameraDistance;
  camera.position.set(
    Math.sin(azimuth) * horizontal,
    Math.sin(FIXED_ELEVATION) * cameraDistance,
    Math.cos(azimuth) * horizontal,
  );
  camera.far = Math.max(50000, cameraDistance * 4 + (EARTH_CIRCUMFERENCE / (2 ** sourceTileZoom)) * 2);
  camera.updateProjectionMatrix();
  if (scene.fog instanceof THREE.Fog) {
    scene.fog.near = Math.max(9000, cameraDistance * 1.8);
    scene.fog.far = Math.max(19000, cameraDistance * 3.8);
  }
  camera.lookAt(0, 0, 0);
}

function updateSourceTileZoom(): void {
  if (!worldReady) return;
  const viewSpan = 2 * cameraDistance * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  let nextZoom = sourceTileZoom;
  // Keep the active tile scale stable around boundaries so scrolling doesn't
  // flicker between LODs. Large jumps can cross several levels in one step.
  const minimumZoom = Math.min(MIN_BUILDING_TILE_ZOOM, maxSourceTileZoom);
  while (nextZoom > minimumZoom && viewSpan > (EARTH_CIRCUMFERENCE / (2 ** nextZoom)) * 1.25) nextZoom -= 1;
  while (nextZoom < maxSourceTileZoom && viewSpan < (EARTH_CIRCUMFERENCE / (2 ** (nextZoom + 1))) * 1.1) nextZoom += 1;
  nextZoom = Math.min(maxSourceTileZoom, Math.max(minimumZoom, nextZoom));
  if (nextZoom !== sourceTileZoom) {
    sourceTileZoom = nextZoom;
    lastTileRange = '';
  }
}

function updateTilePositions(): void {
  for (const record of tileGroups.values()) {
    const tileCount = 2 ** record.tileZoom;
    record.group.position.set(
      (record.rawX / tileCount) * EARTH_CIRCUMFERENCE - cameraTarget.x,
      0,
      (record.tileY / tileCount) * EARTH_CIRCUMFERENCE - cameraTarget.z,
    );
  }
  // Keep the scene origin near the camera. Tile meshes are positioned relative to it,
  // so movement stays numerically stable even when exploring distant places.
  tileRoot.position.set(0, 0, 0);
}

function setStatus(): void {
  let loaded = 0;
  for (const key of desiredTileKeys) if (tileGroups.has(key)) loaded += 1;
  const wanted = desiredTileKeys.size;
  tileCountElement.textContent = String(loaded).padStart(2, '0');
  statusDotElement.classList.toggle('is-online', loaded > 0);
  if (!worldReady) return;
  if (tileErrorCount && loaded === 0) statusElement.textContent = 'TILE SOURCE UNAVAILABLE';
  else if (loaded < wanted) statusElement.textContent = `STREAMING Z${sourceTileZoom} · ${loaded} / ${wanted}`;
  else statusElement.textContent = `WORLD ONLINE · Z${sourceTileZoom} · ${loaded} TILES`;
}

function updateReadout(): void {
  const longitude = worldToLongitude(cameraTarget.x);
  const latitude = worldToLatitude(cameraTarget.z);
  const latHemisphere = latitude >= 0 ? 'N' : 'S';
  const lonHemisphere = longitude >= 0 ? 'E' : 'W';
  coordinatesElement.textContent = `${Math.abs(latitude).toFixed(4)}° ${latHemisphere}  /  ${Math.abs(longitude).toFixed(4)}° ${lonHemisphere}`;
}

function normalizeTileX(x: number, tileCount: number): number {
  return ((x % tileCount) + tileCount) % tileCount;
}

function tileDescriptor(rawX: number, tileY: number): TileDescriptor {
  const count = 2 ** sourceTileZoom;
  const urlX = normalizeTileX(rawX, count);
  return {
    rawX,
    tileY,
    tileZoom: sourceTileZoom,
    urlX,
    key: `${sourceTileZoom}/${rawX}/${tileY}`,
  };
}

function getViewportTileBounds(zoom: number): { minX: number; maxX: number; minY: number; maxY: number } {
  const rect = renderer.domElement.getBoundingClientRect();
  const corners = [
    [rect.left, rect.top],
    [rect.right, rect.top],
    [rect.right, rect.bottom],
    [rect.left, rect.bottom],
  ];
  const points = corners.map(([x, y]) => screenToGround(x, y)).filter(Boolean);
  if (!points.length) {
    const count = 2 ** zoom;
    const x = Math.floor((cameraTarget.x / EARTH_CIRCUMFERENCE) * count);
    const y = Math.floor((cameraTarget.z / EARTH_CIRCUMFERENCE) * count);
    return { minX: x, maxX: x, minY: y, maxY: y };
  }

  const tileCount = 2 ** zoom;
  const scale = tileCount / EARTH_CIRCUMFERENCE;
  const worldXs = points.map((point) => cameraTarget.x + point.x);
  const worldYs = points.map((point) => cameraTarget.z + point.z);
  return {
    minX: Math.floor(Math.min(...worldXs) * scale),
    maxX: Math.floor(Math.max(...worldXs) * scale),
    minY: Math.floor(Math.min(...worldYs) * scale),
    maxY: Math.floor(Math.max(...worldYs) * scale),
  };
}

function updateWantedTiles(force = false): void {
  if (!worldReady) return;
  const count = 2 ** sourceTileZoom;
  const bounds = getViewportTileBounds(sourceTileZoom);
  const bufferX = Math.max(0, Math.floor(TILE_STREAM_CONFIG.buffer.x));
  const bufferY = Math.max(0, Math.floor(TILE_STREAM_CONFIG.buffer.y));
  const minX = bounds.minX - bufferX;
  const maxX = bounds.maxX + bufferX;
  const minY = Math.max(0, bounds.minY - bufferY);
  const maxY = Math.min(count - 1, bounds.maxY + bufferY);
  const rangeKey = `${sourceTileZoom}/${minX}:${maxX}/${minY}:${maxY}`;
  if (!force && rangeKey === lastTileRange) return;
  lastTileRange = rangeKey;

  const wanted = new Map();
  for (let tileY = minY; tileY <= maxY; tileY += 1) {
    for (let tileX = minX; tileX <= maxX; tileX += 1) {
      const descriptor = tileDescriptor(tileX, tileY);
      wanted.set(descriptor.key, descriptor);
    }
  }
  desiredTileDescriptors = wanted;
  desiredTileKeys = new Set(wanted.keys());
  for (let i = queuedTiles.length - 1; i >= 0; i -= 1) {
    if (!desiredTileKeys.has(queuedTiles[i].key)) queuedTiles.splice(i, 1);
  }

  // Discard obsolete hidden candidates, but keep the currently visible tile set
  // on screen until every tile for the new view/LOD has finished loading.
  for (const [key, record] of tileGroups) {
    if (!desiredTileKeys.has(key) && !record.group.visible) removeTile(key, record);
  }

  for (const descriptor of wanted.values()) {
    if (!tileGroups.has(descriptor.key) && !pendingTiles.has(descriptor.key)) {
      queuedTiles.push(descriptor);
    }
  }

  updateTilePositions();
  updateProgressiveTileSet();
  setStatus();
  pumpTileQueue();
}

function isDescendantTile(parent: TileCoordinate, child: TileCoordinate): boolean {
  if (child.tileZoom <= parent.tileZoom) return false;
  const factor = 2 ** (child.tileZoom - parent.tileZoom);
  return Math.floor(child.rawX / factor) === parent.rawX
    && Math.floor(child.tileY / factor) === parent.tileY;
}

function removeTile(key: string, record: TileRecord): void {
  tileRoot.remove(record.group);
  disposeGroup(record.group);
  tileGroups.delete(key);
  pedestrianSimulation.removeBuildingTile(key);
}

function updateProgressiveTileSet(): void {
  if (!desiredTileKeys.size) return;

  // Show fetched tiles immediately. If zooming in over a 3D parent, retain its
  // ground plate but hide its detailed meshes so the child tiles can replace it
  // without z-fighting. Flat, far-zoom parents remain as a visual underlay.
  for (const key of desiredTileKeys) {
    const record = tileGroups.get(key);
    if (!record) continue;
    record.group.visible = true;
    for (const child of record.group.children) {
      child.visible = true;
      child.renderOrder = child.userData.baseRenderOrder ?? 0;
    }
  }

  for (const [parentKey, parent] of [...tileGroups]) {
    if (desiredTileKeys.has(parentKey)) continue;
    const childDescriptors = [...desiredTileDescriptors.values()]
      .filter((descriptor) => isDescendantTile(parent, descriptor));
    if (!childDescriptors.length) continue;

    const loadedChildren = childDescriptors.filter((descriptor) => tileGroups.has(descriptor.key));
    if (!loadedChildren.length) continue;

    if (parent.tileZoom > 12) {
      for (const child of parent.group.children) {
        if (!child.userData.isTerrain) child.visible = false;
      }
    } else {
      for (const child of parent.group.children) {
        if (!child.userData.isTerrain) child.renderOrder = -10;
      }
    }

    if (loadedChildren.length === childDescriptors.length) removeTile(parentKey, parent);
  }

  // A newly loaded coarse tile replaces every finer tile fully contained by it.
  for (const [childKey, child] of [...tileGroups]) {
    if (desiredTileKeys.has(childKey)) continue;
    const coveringTiles = [...desiredTileDescriptors.values()]
      .filter((descriptor) => isDescendantTile(descriptor, child));
    if (coveringTiles.some((descriptor) => tileGroups.has(descriptor.key))) removeTile(childKey, child);
  }

  // Panning at the same LOD has no parent/child overlap. Keep the old area until
  // the requested area is complete, then release only the off-screen cache.
  const complete = [...desiredTileKeys].every((key) => tileGroups.has(key));
  if (complete) {
    for (const [key, record] of [...tileGroups]) {
      if (!desiredTileKeys.has(key)) removeTile(key, record);
    }
  }
}

function pumpTileQueue(): void {
  while (activeTileRequests < TILE_STREAM_CONFIG.maxConcurrentDownloads && queuedTiles.length) {
    const descriptor = queuedTiles.shift();
    if (!desiredTileKeys.has(descriptor.key) || pendingTiles.has(descriptor.key) || tileGroups.has(descriptor.key)) continue;
    pendingTiles.add(descriptor.key);
    activeTileRequests += 1;
    loadTile(descriptor)
      .catch((error) => {
        tileErrorCount += 1;
        console.warn(`Could not load vector tile ${descriptor.key}`, error);
      })
      .finally(() => {
        pendingTiles.delete(descriptor.key);
        activeTileRequests -= 1;
        setStatus();
        pumpTileQueue();
      });
  }
}

async function loadTile(descriptor: TileDescriptor): Promise<void> {
  const tileData = await tiles.download(descriptor.urlX, descriptor.tileY, descriptor.tileZoom);
  if (!desiredTileKeys.has(descriptor.key)) return;
  const converted = await tiles.convert(tileData, { tileY: descriptor.tileY, tileZoom: descriptor.tileZoom });
  if (!desiredTileKeys.has(descriptor.key)) {
    disposeGroup(converted.group);
    return;
  }
  const group = converted.group;
  group.visible = true;
  const record: TileRecord = { group, rawX: descriptor.rawX, tileY: descriptor.tileY, tileZoom: descriptor.tileZoom, buildingBounds: converted.buildingBounds };
  tileGroups.set(descriptor.key, record);
  tileRoot.add(group);
  const tileCount = 2 ** descriptor.tileZoom;
  const tileOriginX = (descriptor.rawX / tileCount) * EARTH_CIRCUMFERENCE;
  const tileOriginZ = (descriptor.tileY / tileCount) * EARTH_CIRCUMFERENCE;
  pedestrianSimulation.addBuildingTile(descriptor.key, tileOriginX, tileOriginZ, converted.buildingBounds);
  updateTilePositions();
  updateProgressiveTileSet();
  setStatus();
}

function disposeGroup(group: THREE.Group): void {
  group.traverse((object) => {
    if (object instanceof THREE.Mesh) object.geometry.dispose();
  });
}

function updateCameraAndTiles(): void {
  // Keep every tile near the origin so large Mercator coordinates never reach the GPU.
  updateSourceTileZoom();
  tileRoot.position.set(0, 0, 0);
  pedestrianSimulation.setOrigin(cameraTarget.x, cameraTarget.z);
  for (const record of tileGroups.values()) {
    const tileCount = 2 ** record.tileZoom;
    record.group.position.set(
      (record.rawX / tileCount) * EARTH_CIRCUMFERENCE - cameraTarget.x,
      0,
      (record.tileY / tileCount) * EARTH_CIRCUMFERENCE - cameraTarget.z,
    );
  }

  const horizontal = Math.cos(FIXED_ELEVATION) * cameraDistance;
  camera.position.set(
    Math.sin(azimuth) * horizontal,
    Math.sin(FIXED_ELEVATION) * cameraDistance,
    Math.cos(azimuth) * horizontal,
  );
  camera.lookAt(0, 0, 0);
  updateReadout();
  updateWantedTiles();
}

async function initializeTileSource(): Promise<void> {
  statusElement.textContent = 'READING TILE SOURCE';
  const styleResponse = await fetch(STYLE_URL);
  if (!styleResponse.ok) throw new Error(`Style request failed: ${styleResponse.status}`);
  const style = await styleResponse.json();
  const sources = Object.values(style.sources as Record<string, { type?: string; url?: string }>);
  const vectorSource = sources.find((source) => source.type === 'vector' && source.url);
  if (!vectorSource) throw new Error('The OpenFreeMap style has no vector source');
  const metadataResponse = await fetch(vectorSource.url);
  if (!metadataResponse.ok) throw new Error(`Tile metadata request failed: ${metadataResponse.status}`);
  const metadata = await metadataResponse.json();
  if (!metadata.tiles?.length) throw new Error('The vector source did not provide tile URLs');
  const advertisedMaxZoom = Number(metadata.maxzoom ?? 14);
  maxSourceTileZoom = Math.min(14, Math.max(0, Number.isFinite(advertisedMaxZoom) ? Math.floor(advertisedMaxZoom) : 14));
  sourceTileZoom = Math.min(maxSourceTileZoom, Math.max(0, sourceTileZoom));
  tiles.configure(metadata.tiles[0], maxSourceTileZoom);
  await tiles.worker.init();
  cameraDistance = clampCameraDistance(cameraDistance);
  worldReady = true;
  statusElement.textContent = 'STREAMING VECTOR TILES';
  updateSourceTileZoom();
  updateWantedTiles(true);
}

function moveToCity(key: string): void {
  if (!(key in cities)) return;
  const city = cities[key as keyof typeof cities];
  if (!city) return;
  cameraTarget.x = longitudeToWorldX(city.lng);
  cameraTarget.z = latitudeToWorldY(city.lat);
  pedestrianSimulation.resetAt(cameraTarget.x, cameraTarget.z);
  cameraDistance = clampCameraDistance(3100);
  lastTileRange = '';
  locationButtons.forEach((button) => {
    const selected = button.dataset.location === key;
    button.classList.toggle('is-active', selected);
    if (selected) button.setAttribute('aria-current', 'location');
    else button.removeAttribute('aria-current');
  });
  updateCameraAndTiles();
}

locationButtons.forEach((button) => button.addEventListener('click', () => {
  if (button.dataset.location) moveToCity(button.dataset.location);
}));
function rotateCamera(direction = 1): void {
  azimuth = (azimuth + direction * ROTATION_STEP + Math.PI * 2) % (Math.PI * 2);
  updateCameraAndTiles();
}

document.querySelector('#rotate-view').addEventListener('click', () => rotateCamera(1));
document.querySelector('#reset-view').addEventListener('click', () => {
  azimuth = Math.PI / 4;
  moveToCity('san-francisco');
});

window.addEventListener('keydown', (event) => {
  if (event.target instanceof HTMLElement && ['INPUT', 'TEXTAREA'].includes(event.target.tagName)) return;
  if (event.key.toLowerCase() === 'q') rotateCamera(-1);
  if (event.key.toLowerCase() === 'e') rotateCamera(1);
});

renderer.domElement.addEventListener('contextmenu', (event) => event.preventDefault());
renderer.domElement.addEventListener('pointerdown', (event) => {
  const point = screenToGround(event.clientX, event.clientY);
  dragging = { id: event.pointerId, groundPoint: point };
  renderer.domElement.setPointerCapture(event.pointerId);
  renderer.domElement.classList.add('is-dragging');
});
renderer.domElement.addEventListener('pointermove', (event) => {
  if (!dragging || dragging.id !== event.pointerId) return;
  const groundPoint = screenToGround(event.clientX, event.clientY);
  if (!groundPoint || !dragging.groundPoint) {
    dragging.groundPoint = groundPoint;
    return;
  }

  // Keep the map point grabbed on pointer-down under the cursor while dragging.
  cameraTarget.x += dragging.groundPoint.x - groundPoint.x;
  cameraTarget.z = THREE.MathUtils.clamp(
    cameraTarget.z + dragging.groundPoint.z - groundPoint.z,
    0,
    EARTH_CIRCUMFERENCE,
  );
  dragging.groundPoint = groundPoint;
  updateCameraAndTiles();
});
function stopDragging(event: PointerEvent): void {
  if (!dragging || dragging.id !== event.pointerId) return;
  dragging = null;
  renderer.domElement.classList.remove('is-dragging');
}
renderer.domElement.addEventListener('pointerup', stopDragging);
renderer.domElement.addEventListener('pointercancel', stopDragging);
renderer.domElement.addEventListener('wheel', (event) => {
  event.preventDefault();
  // Trackpad two-finger scroll arrives as pixel-mode wheel deltas; Ctrl/Meta-wheel
  // is the browser's trackpad-pinch gesture. Line-mode mouse wheels and Shift-wheel
  // retain conventional zoom behavior.
  const zoomGesture = event.ctrlKey || event.metaKey || event.shiftKey || event.deltaMode === WheelEvent.DOM_DELTA_LINE;
  const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
    : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? window.innerHeight
      : 1;
  if (zoomGesture) {
    const sensitivity = event.ctrlKey || event.metaKey ? TRACKPAD_PINCH_SENSITIVITY : 0.001;
    zoomByWheelDelta(event.deltaY * unit, sensitivity);
  } else {
    panMapByPixels(event.deltaX * unit * TRACKPAD_PAN_SENSITIVITY, event.deltaY * unit * TRACKPAD_PAN_SENSITIVITY);
  }
}, { passive: false });

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
  renderer.setSize(window.innerWidth, window.innerHeight);
  updateCameraAndTiles();
});

function animate() {
  requestAnimationFrame(animate);
  updateCamera();
  pedestrianSimulation.update(simulationClock.getDelta());
  renderer.render(scene, camera);
}

updateCameraAndTiles();
animate();
initializeTileSource().catch((error) => {
  console.error('Could not initialize OpenFreeMap vector tiles:', error);
  statusElement.textContent = 'TILE SOURCE UNAVAILABLE';
});
