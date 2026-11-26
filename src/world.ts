import * as THREE from 'three';
import type { CameraController, TileCoordinate } from './camera.ts';
import type { DecodedTileData, LoadedTile, TileView } from './tiles.ts';

interface RenderedTile extends TileCoordinate {
  key: string;
  group: THREE.Group;
  buildingMesh: THREE.Mesh | null;
  buildingVertexRanges: Uint32Array;
  buildingFaceRanges: Uint32Array;
}

const FLOOR_BASE_COLOR = '#aeb99a';
const GRASS_COLOR = '#668c52';
const PARK_COLOR = '#87a968';
const WATER_COLOR = '#5791ad';
const STREET_COLOR = '#777b78';
const PATH_COLOR = '#c5b58f';
const BRIDGE_COLOR = '#66696b';
const TILE_CACHE_MAX = 169;

/** Three.js renderer that reacts to camera and tile-loader events. */
export class World {
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly renderer: THREE.WebGLRenderer;
  readonly canvas: HTMLCanvasElement;

  private readonly tileRoot = new THREE.Group();
  private readonly tileGroups = new Map<string, RenderedTile>();
  private readonly buildingMaterial = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    roughness: 0.92,
    vertexColors: true,
    flatShading: true,
  });
  private readonly hoverRaycaster = new THREE.Raycaster();
  private readonly hoverPointer = new THREE.Vector2();
  private readonly hoverColor = new THREE.Color('#ffd54f');
  private cameraController: CameraController | null = null;
  private desiredKeys = new Set<string>();
  private sourceZoom = 14;
  private hoveredBuilding: { tileKey: string; index: number; originalColors: Float32Array } | null = null;
  private readonly clock = new THREE.Clock();

  constructor(root: HTMLElement) {
    this.scene.background = new THREE.Color('#dce3d5');
    this.scene.fog = new THREE.Fog('#dce3d5', 275, 1320);
    this.camera = new THREE.PerspectiveCamera(38, window.innerWidth / window.innerHeight, 0.1, 5000);
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.1;
    this.canvas = this.renderer.domElement;
    root.appendChild(this.canvas);

    this.scene.add(new THREE.HemisphereLight('#fff8e8', '#718064', 2));
    const sunlight = new THREE.DirectionalLight('#fff3dc', 2.2);
    sunlight.position.set(-120, 240, -150);
    this.scene.add(sunlight);
    this.scene.add(this.tileRoot);

    this.canvas.addEventListener('pointermove', this.updateBuildingHover);
    this.canvas.addEventListener('pointerleave', this.clearBuildingHover);
    this.canvas.addEventListener('pointerdown', this.clearBuildingHover);
  }

  updateCamera(camera: CameraController): void {
    this.cameraController = camera;
    this.updateTilePositions();
  }

  setTileView(view: TileView): void {
    this.sourceZoom = view.zoom;
    this.desiredKeys = new Set(view.desiredKeys);
    this.updateTileVisibility();
  }

  update(tile: LoadedTile): void {
    const camera = this.cameraController;
    if (!camera) return;
    const group = this.makeTileGroup(tile.data, tile.z);
    group.position.copy(camera.tilePosition(tile));
    this.tileRoot.add(group);
    const buildingMesh = group.userData.buildingMesh as THREE.Mesh | undefined;
    if (buildingMesh) buildingMesh.userData.tileKey = tile.key;
    this.tileGroups.set(tile.key, {
      ...tile,
      group,
      buildingMesh: buildingMesh ?? null,
      buildingVertexRanges: tile.data.buildings.vertexRanges,
      buildingFaceRanges: tile.data.buildings.faceRanges,
    });
    this.updateTileVisibility();
  }

  remove(key: string): void {
    const tile = this.tileGroups.get(key);
    if (!tile) return;
    if (this.hoveredBuilding?.tileKey === key) this.clearBuildingHover();
    this.tileRoot.remove(tile.group);
    this.disposeTile(tile.group);
    this.tileGroups.delete(key);
    this.updateTileVisibility();
  }

  resize(width: number, height: number): void {
    this.cameraController?.resize(width, height);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
    this.renderer.setSize(width, height);
  }

  start(update: (dt: number) => void): void {
    this.clock.start();
    this.renderer.setAnimationLoop(() => {
      update(Math.min(this.clock.getDelta(), 0.05));
      this.render();
    });
  }

  stop(): void {
    this.renderer.setAnimationLoop(null);
    this.clock.stop();
  }

  render(): void {
    if (this.scene.fog instanceof THREE.Fog && this.cameraController) {
      this.scene.fog.near = this.cameraController.cameraDistance * 5;
      this.scene.fog.far = this.cameraController.cameraDistance * 24;
    }
    this.renderer.render(this.scene, this.camera);
  }

  private updateTilePositions(): void {
    const camera = this.cameraController;
    if (!camera) return;
    for (const tile of this.tileGroups.values()) tile.group.position.copy(camera.tilePosition(tile));
  }

  private updateTileVisibility(): void {
    let loadedCount = 0;
    for (const key of this.desiredKeys) if (this.tileGroups.has(key)) loadedCount += 1;
    const complete = this.desiredKeys.size > 0 && loadedCount === this.desiredKeys.size;
    const hasNewZoomTile = loadedCount > 0;
    const hasFallbackZoom = [...this.tileGroups.values()].some((tile) => tile.z !== this.sourceZoom);

    for (const [key, tile] of this.tileGroups) {
      const desired = tile.z === this.sourceZoom && this.desiredKeys.has(key);
      tile.group.visible = desired || !complete;
      const buildings = tile.buildingMesh;
      if (buildings) buildings.visible = tile.z === this.sourceZoom || !hasNewZoomTile;
      const ground = tile.group.userData.ground as THREE.Mesh | undefined;
      if (ground) ground.position.y = desired && hasFallbackZoom && !complete ? -0.018 : -0.02;
    }
  }

  private makeFloorTexture(data: DecodedTileData, span: number): THREE.CanvasTexture {
    const resolution = 512;
    const canvas = document.createElement('canvas');
    canvas.width = resolution;
    canvas.height = resolution;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not create tile floor canvas');
    context.fillStyle = FLOOR_BASE_COLOR;
    context.fillRect(0, 0, resolution, resolution);
    this.paintPolygons(context, data.grass, span, resolution, GRASS_COLOR);
    this.paintPolygons(context, data.parks, span, resolution, PARK_COLOR);
    this.paintPolygons(context, data.water, span, resolution, WATER_COLOR);
    this.paintPolygons(context, data.streets, span, resolution, STREET_COLOR);
    this.paintPolygons(context, data.paths, span, resolution, PATH_COLOR);
    this.paintPolygons(context, data.bridges, span, resolution, BRIDGE_COLOR);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
    return texture;
  }

  private paintPolygons(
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

  private makeTileGroup(decoded: DecodedTileData, zoom: number): THREE.Group {
    const camera = this.cameraController!;
    const group = new THREE.Group();
    const span = camera.tileSpan(zoom);
    const groundGeometry = new THREE.PlaneGeometry(span * 0.998, span * 0.998);
    groundGeometry.rotateX(-Math.PI / 2);
    const groundMaterial = new THREE.MeshStandardMaterial({ map: this.makeFloorTexture(decoded, span), roughness: 1 });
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
      const buildings = new THREE.Mesh(geometry, this.buildingMaterial);
      group.userData.buildingMesh = buildings;
      group.add(buildings);
    }

    return group;
  }

  private disposeTile(group: THREE.Group): void {
    group.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      object.geometry.dispose();
      if (!object.userData.ownsMaterial) return;
      const materials = Array.isArray(object.material) ? object.material : [object.material];
      for (const material of materials) {
        material.map?.dispose();
        material.dispose();
      }
    });
  }

  private findBuildingIndex(faceRanges: Uint32Array, faceIndex: number): number {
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

  private readonly clearBuildingHover = (): void => {
    if (!this.hoveredBuilding) return;
    const tile = this.tileGroups.get(this.hoveredBuilding.tileKey);
    const mesh = tile?.buildingMesh;
    if (tile && mesh) {
      const start = tile.buildingVertexRanges[this.hoveredBuilding.index * 2];
      const end = tile.buildingVertexRanges[this.hoveredBuilding.index * 2 + 1];
      const colors = mesh.geometry.getAttribute('color') as THREE.BufferAttribute;
      for (let vertex = start; vertex < end; vertex += 1) {
        const offset = (vertex - start) * 3;
        colors.setXYZ(vertex, this.hoveredBuilding.originalColors[offset], this.hoveredBuilding.originalColors[offset + 1], this.hoveredBuilding.originalColors[offset + 2]);
      }
      colors.needsUpdate = true;
    }
    this.hoveredBuilding = null;
    this.canvas.classList.remove('is-building-hovered');
  };

  private setBuildingHover(tileKey: string, buildingIndex: number): void {
    if (this.hoveredBuilding?.tileKey === tileKey && this.hoveredBuilding.index === buildingIndex) return;
    this.clearBuildingHover();
    const tile = this.tileGroups.get(tileKey);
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
      colors.setXYZ(vertex, this.hoverColor.r, this.hoverColor.g, this.hoverColor.b);
    }
    colors.needsUpdate = true;
    this.hoveredBuilding = { tileKey, index: buildingIndex, originalColors };
    this.canvas.classList.add('is-building-hovered');
  }

  private readonly updateBuildingHover = (event: PointerEvent): void => {
    if (event.buttons) return;
    const rect = this.canvas.getBoundingClientRect();
    this.hoverPointer.set(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
    this.camera.updateMatrixWorld(true);
    this.scene.updateMatrixWorld(true);
    this.hoverRaycaster.setFromCamera(this.hoverPointer, this.camera);
    const meshes = [...this.tileGroups.values()]
      .filter((tile) => tile.group.visible && tile.buildingMesh?.visible)
      .map((tile) => tile.buildingMesh!);
    const hit = this.hoverRaycaster.intersectObjects(meshes, false)[0];
    if (!hit || hit.faceIndex === undefined) {
      this.clearBuildingHover();
      return;
    }
    const key = hit.object.userData.tileKey as string | undefined;
    const tile = key ? this.tileGroups.get(key) : undefined;
    if (!key || !tile) {
      this.clearBuildingHover();
      return;
    }
    const buildingIndex = this.findBuildingIndex(tile.buildingFaceRanges, hit.faceIndex);
    if (buildingIndex < 0) this.clearBuildingHover();
    else this.setBuildingHover(key, buildingIndex);
  };
}
