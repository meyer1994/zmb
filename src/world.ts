import * as THREE from 'three';
import type { CameraController } from './camera.ts';
import { tilePosition, tileSpan, type TileCoordinate } from './utils.ts';
import type { DecodedTileData, LoadedTile } from './tiles.ts';

interface RenderedTile extends TileCoordinate {
  key: string;
  group: THREE.Group;
  buildingMesh: THREE.Mesh | null;
  buildingVertexRanges: Uint32Array;
  buildingFaceRanges: Uint32Array;
}

/** Three.js renderer; the WebGL renderer frustum-culls active tile meshes automatically. */
export class World {
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly renderer: THREE.WebGLRenderer;
  readonly canvas: HTMLCanvasElement;

  private readonly tileRoot = new THREE.Group();
  private readonly tileGroups = new Map<string, RenderedTile>();
  private activeTileKeys = new Set<string>();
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
  private hoveredBuilding: { tileKey: string; index: number; originalColors: Float32Array } | null = null;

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

  resize(width: number, height: number): void {
    this.cameraController?.resize(width, height);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
    this.renderer.setSize(width, height);
  }

  setActiveTileKeys(keys: Iterable<string>): void {
    const nextKeys = new Set(keys);
    for (const key of this.tileGroups.keys()) {
      if (!nextKeys.has(key)) this.removeTile(key);
    }
    this.activeTileKeys = nextKeys;
  }

  addTile(tile: LoadedTile): void {
    if (!this.activeTileKeys.has(tile.key) || this.tileGroups.has(tile.key)) return;
    const group = this.makeTileGroup(tile.data, tile.z);
    this.positionTile(tile, group);
    const buildingMesh = group.userData.buildingMesh as THREE.Mesh | undefined;
    if (buildingMesh) buildingMesh.userData.tileKey = tile.key;
    const rendered: RenderedTile = {
      x: tile.x,
      y: tile.y,
      z: tile.z,
      key: tile.key,
      group,
      buildingMesh: buildingMesh ?? null,
      buildingVertexRanges: tile.data.buildings.vertexRanges,
      buildingFaceRanges: tile.data.buildings.faceRanges,
    };
    this.tileGroups.set(tile.key, rendered);
    this.tileRoot.add(group);
  }

  removeTile(key: string): void {
    const tile = this.tileGroups.get(key);
    if (!tile) return;
    this.tileGroups.delete(key);
    this.disposeRenderedTile(tile);
  }

  render(): void {
    const camera = this.cameraController;
    if (this.scene.fog instanceof THREE.Fog && camera) {
      this.scene.fog.near = camera.position.y * 5;
      this.scene.fog.far = camera.position.y * 24;
    }
    this.renderer.render(this.scene, this.camera);
  }

  private disposeRenderedTile(tile: RenderedTile): void {
    if (this.hoveredBuilding?.tileKey === tile.key) {
      this.hoveredBuilding = null;
      this.canvas.classList.remove('is-building-hovered');
    }
    this.tileRoot.remove(tile.group);
    this.disposeTile(tile.group);
  }

  private updateTilePositions(): void {
    for (const tile of this.tileGroups.values()) this.positionTile(tile, tile.group);
  }

  private positionTile(tile: TileCoordinate, group: THREE.Group): void {
    const camera = this.cameraController;
    if (!camera) return;
    const position = tilePosition(tile, camera.position);
    group.position.set(position.x, position.y, position.z);
  }

  private makeFloorTexture(image: ImageBitmap): THREE.Texture {
    const texture = new THREE.Texture(image);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.flipY = false;
    texture.needsUpdate = true;
    texture.anisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
    return texture;
  }

  private makeTileGroup(decoded: DecodedTileData, zoom: number): THREE.Group {
    const camera = this.cameraController!;
    const group = new THREE.Group();
    const span = tileSpan(zoom);
    const groundGeometry = new THREE.PlaneGeometry(span * 0.998, span * 0.998);
    groundGeometry.rotateX(-Math.PI / 2);
    const groundMaterial = new THREE.MeshStandardMaterial({ map: this.makeFloorTexture(decoded.floorImage), roughness: 1 });
    const ground = new THREE.Mesh(groundGeometry, groundMaterial);
    ground.position.set(span / 2, -0.02, span / 2);
    ground.userData.ownsMaterial = true;
    group.userData.ground = ground;
    group.add(ground);

    if (decoded.buildings.positions.length) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(decoded.buildings.positions, 3));
      geometry.setAttribute('color', new THREE.BufferAttribute(decoded.buildings.colors, 3));
      geometry.setAttribute('normal', new THREE.BufferAttribute(decoded.buildings.normals, 3));
      geometry.setIndex(new THREE.BufferAttribute(decoded.buildings.indices, 1));
      geometry.boundingSphere = new THREE.Sphere(
        new THREE.Vector3(...decoded.buildings.bounds.center),
        decoded.buildings.bounds.radius,
      );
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
