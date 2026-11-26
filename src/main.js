import * as THREE from 'three';
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import './style.css';

const STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';
const EARTH_CIRCUMFERENCE = 40075016.68557849;
const TILE_EXTENT_FALLBACK = 4096;
// Prefetch this many tile rings beyond the camera viewport bounds.
const TILE_STREAM_CONFIG = {
  buffer: { x: 1, y: 1 },
  maxConcurrentDownloads: 6,
};
const MIN_BUILDING_TILE_ZOOM = 14;
const TRACKPAD_PAN_SENSITIVITY = 0.55;
const TRACKPAD_PINCH_SENSITIVITY = 0.0018;
const BUILDING_PALETTE = ['#d4be96', '#c7b189', '#dfcba5', '#bda77f', '#e0c99c', '#cdbb9d'];
const LAND_PALETTE = {
  grass: '#adbf8b',
  park: '#9eb47b',
  wood: '#81986d',
  pitch: '#c0bd8d',
};
const ROAD_PALETTE = {
  motorway: '#d5ad75',
  primary: '#e4c38d',
  secondary: '#ead7b1',
  local: '#f0e5cf',
  path: '#d7c5a0',
  bridge: '#ddc292',
};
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
const locationButtons = [...document.querySelectorAll('.location-chip')];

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

const makeFlatMaterial = (color) => new THREE.MeshBasicMaterial({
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

const materials = {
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

const tileRoot = new THREE.Group();
scene.add(tileRoot);
const tileGroups = new Map();
const pendingTiles = new Set();
const queuedTiles = [];
let desiredTileKeys = new Set();
let desiredTileDescriptors = new Map();
let activeTileRequests = 0;
let tileTemplate = null;
let sourceTileZoom = 14;
let maxSourceTileZoom = 14;
let worldReady = false;
let tileErrorCount = 0;

const start = cities['san-francisco'];
const cameraTarget = { x: longitudeToWorldX(start.lng), z: latitudeToWorldY(start.lat) };
const FIXED_ELEVATION = THREE.MathUtils.degToRad(52);
const ROTATION_STEP = Math.PI / 2;
let azimuth = Math.PI / 4;
let cameraDistance = 3100;
let lastTileRange = '';
let dragging = null;

function longitudeToWorldX(longitude) {
  return ((longitude + 180) / 360) * EARTH_CIRCUMFERENCE;
}

function latitudeToWorldY(latitude) {
  const clamped = THREE.MathUtils.clamp(latitude, -85.0511, 85.0511);
  const radians = THREE.MathUtils.degToRad(clamped);
  return ((1 - Math.asinh(Math.tan(radians)) / Math.PI) / 2) * EARTH_CIRCUMFERENCE;
}

function worldToLongitude(x) {
  const longitude = (x / EARTH_CIRCUMFERENCE) * 360 - 180;
  return ((longitude + 180) % 360 + 360) % 360 - 180;
}

function worldToLatitude(z) {
  const normalized = THREE.MathUtils.clamp(z / EARTH_CIRCUMFERENCE, 0, 1);
  return THREE.MathUtils.radToDeg(Math.atan(Math.sinh(Math.PI * (1 - 2 * normalized))));
}

function latitudeAtTileY(y, zoom) {
  const normalizedY = (y + 0.5) / (2 ** zoom);
  return THREE.MathUtils.radToDeg(Math.atan(Math.sinh(Math.PI * (1 - 2 * normalizedY))));
}

function maximumCameraDistance() {
  const minimumZoom = Math.min(MIN_BUILDING_TILE_ZOOM, Math.max(0, maxSourceTileZoom));
  const tileSpan = EARTH_CIRCUMFERENCE / (2 ** minimumZoom);
  const visibleSpanLimit = tileSpan * 1.22;
  return visibleSpanLimit / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
}

function clampCameraDistance(distance) {
  return Math.min(maximumCameraDistance(), Math.max(500, distance));
}

function screenToGround(clientX, clientY) {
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

function panMapByPixels(deltaX, deltaY) {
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

function zoomByWheelDelta(deltaY, sensitivity = 0.001) {
  cameraDistance = clampCameraDistance(cameraDistance * Math.exp(deltaY * sensitivity));
  updateCameraAndTiles();
}

function updateCamera() {
  const horizontal = Math.cos(FIXED_ELEVATION) * cameraDistance;
  camera.position.set(
    Math.sin(azimuth) * horizontal,
    Math.sin(FIXED_ELEVATION) * cameraDistance,
    Math.cos(azimuth) * horizontal,
  );
  camera.far = Math.max(50000, cameraDistance * 4 + (EARTH_CIRCUMFERENCE / (2 ** sourceTileZoom)) * 2);
  camera.updateProjectionMatrix();
  scene.fog.near = Math.max(9000, cameraDistance * 1.8);
  scene.fog.far = Math.max(19000, cameraDistance * 3.8);
  camera.lookAt(0, 0, 0);
}

function updateSourceTileZoom() {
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

function updateTilePositions() {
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

function setStatus() {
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

function updateReadout() {
  const longitude = worldToLongitude(cameraTarget.x);
  const latitude = worldToLatitude(cameraTarget.z);
  const latHemisphere = latitude >= 0 ? 'N' : 'S';
  const lonHemisphere = longitude >= 0 ? 'E' : 'W';
  coordinatesElement.textContent = `${Math.abs(latitude).toFixed(4)}° ${latHemisphere}  /  ${Math.abs(longitude).toFixed(4)}° ${lonHemisphere}`;
}

function normalizeTileX(x, tileCount) {
  return ((x % tileCount) + tileCount) % tileCount;
}

function tileDescriptor(rawX, tileY) {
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

function getViewportTileBounds(zoom) {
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

function updateWantedTiles(force = false) {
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
    if (!desiredTileKeys.has(key) && !record.group.visible) {
      tileRoot.remove(record.group);
      disposeGroup(record.group);
      tileGroups.delete(key);
    }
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

function isDescendantTile(parent, child) {
  if (child.tileZoom <= parent.tileZoom) return false;
  const factor = 2 ** (child.tileZoom - parent.tileZoom);
  return Math.floor(child.rawX / factor) === parent.rawX
    && Math.floor(child.tileY / factor) === parent.tileY;
}

function removeTile(key, record) {
  tileRoot.remove(record.group);
  disposeGroup(record.group);
  tileGroups.delete(key);
}

function updateProgressiveTileSet() {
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

function pumpTileQueue() {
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

async function downloadTile(x, y, z) {
  if (!tileTemplate) throw new Error('Vector tile source is not initialized');
  if (![x, y, z].every(Number.isFinite)) throw new TypeError('Tile x, y and z must be finite numbers');

  const tileZoom = Math.min(maxSourceTileZoom, Math.max(0, Math.floor(z)));
  const count = 2 ** tileZoom;
  const tileX = normalizeTileX(Math.floor(x), count);
  const tileY = Math.floor(y);
  if (tileY < 0 || tileY >= count) throw new RangeError(`Tile y=${tileY} is outside zoom ${tileZoom}`);

  const url = tileTemplate
    .replace('{z}', String(tileZoom))
    .replace('{x}', String(tileX))
    .replace('{y}', String(tileY));
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} for tile ${tileZoom}/${tileX}/${tileY}`);
  return { x: tileX, y: tileY, z: tileZoom, bytes: new Uint8Array(await response.arrayBuffer()) };
}

function convertTile(tileData) {
  const vectorTile = new VectorTile(new PbfReader(tileData.bytes));
  return buildTile(vectorTile, { tileY: tileData.y, tileZoom: tileData.z });
}

async function loadTile(descriptor) {
  const tileData = await downloadTile(descriptor.urlX, descriptor.tileY, descriptor.tileZoom);
  if (!desiredTileKeys.has(descriptor.key)) return;
  const group = convertTile(tileData);
  if (!desiredTileKeys.has(descriptor.key)) {
    disposeGroup(group);
    return;
  }
  group.visible = true;
  const record = { group, rawX: descriptor.rawX, tileY: descriptor.tileY, tileZoom: descriptor.tileZoom };
  tileGroups.set(descriptor.key, record);
  tileRoot.add(group);
  updateTilePositions();
  updateProgressiveTileSet();
  setStatus();
}

function signedArea(ring) {
  let area = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    area += ring[j].x * ring[i].y - ring[i].x * ring[j].y;
  }
  return area / 2;
}

function splitPolygonRings(rings) {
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

function ringToShapePoints(ring, unitsPerPoint) {
  const points = ring.map((point) => new THREE.Vector2(point.x * unitsPerPoint, -point.y * unitsPerPoint));
  if (points.length > 1 && points[0].distanceToSquared(points[points.length - 1]) < 1e-8) points.pop();
  return points;
}

function createShape(polygon, unitsPerPoint) {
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

function polygonGeometries(rings, unitsPerPoint, height = 0, extruded = false) {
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

function addBucket(buckets, name, geometry) {
  if (!geometry || geometry.getAttribute('position').count === 0) {
    geometry?.dispose();
    return;
  }
  if (!buckets.has(name)) buckets.set(name, []);
  buckets.get(name).push(geometry);
}

function mergeBuckets(group, buckets, materialMap, verticalOffset = 0, renderOrder = 0) {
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
    mesh.frustumCulled = true;
    group.add(mesh);
  }
}

function mergeColorBuckets(group, buckets, colorByBucket, material, verticalOffset = 0, renderOrder = 0) {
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
  mesh.frustumCulled = true;
  group.add(mesh);
}

function featureMaterialIndex(feature, index) {
  let value = Number(feature.id ?? index * 31 + Number(feature.properties?.render_height ?? 0));
  value = Math.abs(Math.trunc(value));
  return value % BUILDING_PALETTE.length;
}

function getRoadStyle(properties) {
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

function createRoadRibbon(lines, unitsPerPoint, width, height) {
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

function groundTile(span, flatMode) {
  const geometry = new THREE.PlaneGeometry(span, span);
  geometry.rotateX(-Math.PI / 2);
  geometry.translate(span / 2, -1.2, span / 2);
  const mesh = new THREE.Mesh(geometry, flatMode ? materials.flat.ground : materials.ground);
  mesh.userData.isTerrain = true;
  mesh.userData.baseRenderOrder = 0;
  mesh.renderOrder = 0;
  return mesh;
}

function buildTile(vectorTile, descriptor) {
  const group = new THREE.Group();
  const tileCount = 2 ** descriptor.tileZoom;
  const span = EARTH_CIRCUMFERENCE / tileCount;
  const tileLatitude = latitudeAtTileY(descriptor.tileY, descriptor.tileZoom);
  const localScale = Math.cos(THREE.MathUtils.degToRad(tileLatitude));
  // At small vector-tile zooms there are no buildings; render land/water/roads as
  // ordered flat layers instead of relying on sub-pixel height offsets and depth precision.
  const flatMode = descriptor.tileZoom <= 12;
  const buildingColors = new Map();
  const waterBuckets = new Map([['water', []]]);
  const landBuckets = new Map([['grass', []], ['park', []], ['wood', []], ['pitch', []]]);
  const roadBuckets = new Map(Object.keys(ROAD_PALETTE).map((key) => [key, []]));
  const buildings = new Map(BUILDING_PALETTE.map((_, index) => [`building-${index}`, []]));
  const unitsForLayer = (layer) => span / (layer.extent || TILE_EXTENT_FALLBACK);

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
      const category = feature.properties.class;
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
      for (const geometry of polygonGeometries(feature.loadGeometry(), units, height - base, true)) {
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

  mergeColorBuckets(group, landBuckets, LAND_PALETTE, flatMode ? materials.flat.land : materials.land, flatMode ? 0 : 0.04, 1);
  mergeBuckets(group, waterBuckets, new Map([['water', flatMode ? materials.flat.water : materials.water]]), flatMode ? 0 : 0.05, 2);
  mergeColorBuckets(group, buildings, buildingColors, flatMode ? materials.flat.building : materials.building, 0, 3);
  mergeColorBuckets(group, roadBuckets, ROAD_PALETTE, flatMode ? materials.flat.road : materials.road, 0, 4);

  return group;
}

function disposeGroup(group) {
  group.traverse((object) => {
    if (object.geometry) object.geometry.dispose();
  });
}

function updateCameraAndTiles() {
  // Keep every tile near the origin so large Mercator coordinates never reach the GPU.
  updateSourceTileZoom();
  tileRoot.position.set(0, 0, 0);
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

async function initializeTileSource() {
  statusElement.textContent = 'READING TILE SOURCE';
  const styleResponse = await fetch(STYLE_URL);
  if (!styleResponse.ok) throw new Error(`Style request failed: ${styleResponse.status}`);
  const style = await styleResponse.json();
  const vectorSource = Object.values(style.sources).find((source) => source.type === 'vector' && source.url);
  if (!vectorSource) throw new Error('The OpenFreeMap style has no vector source');
  const metadataResponse = await fetch(vectorSource.url);
  if (!metadataResponse.ok) throw new Error(`Tile metadata request failed: ${metadataResponse.status}`);
  const metadata = await metadataResponse.json();
  if (!metadata.tiles?.length) throw new Error('The vector source did not provide tile URLs');
  tileTemplate = metadata.tiles[0];
  const advertisedMaxZoom = Number(metadata.maxzoom ?? 14);
  maxSourceTileZoom = Math.min(14, Math.max(0, Number.isFinite(advertisedMaxZoom) ? Math.floor(advertisedMaxZoom) : 14));
  sourceTileZoom = Math.min(maxSourceTileZoom, Math.max(0, sourceTileZoom));
  cameraDistance = clampCameraDistance(cameraDistance);
  worldReady = true;
  statusElement.textContent = 'STREAMING VECTOR TILES';
  updateSourceTileZoom();
  updateWantedTiles(true);
}

function moveToCity(key) {
  const city = cities[key];
  if (!city) return;
  cameraTarget.x = longitudeToWorldX(city.lng);
  cameraTarget.z = latitudeToWorldY(city.lat);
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

locationButtons.forEach((button) => button.addEventListener('click', () => moveToCity(button.dataset.location)));
function rotateCamera(direction = 1) {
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
  dragging = { id: event.pointerId, groundPoint: screenToGround(event.clientX, event.clientY) };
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
function stopDragging(event) {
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
  renderer.render(scene, camera);
}

updateCameraAndTiles();
animate();
initializeTileSource().catch((error) => {
  console.error('Could not initialize OpenFreeMap vector tiles:', error);
  statusElement.textContent = 'TILE SOURCE UNAVAILABLE';
});
