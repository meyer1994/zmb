import * as THREE from 'three';
import { WebGPURenderer } from 'three/webgpu';

import type { DotFrame } from './simulation.ts';
import type { BuildingGeometryData, DecodedTileData, LoadedTile } from './tiles.types.ts';
import { type MapOrigin, type TileCoordinate, tilePosition, tileSpan, worldPositionFromLngLat } from './utils.ts';

interface RenderedTile extends TileCoordinate {
  key: string;
  group: THREE.Group;
  buildingMesh: THREE.Mesh | null;
  buildingVertexRanges: Uint32Array;
  buildingFaceRanges: Uint32Array;
  data: DecodedTileData;
}

const DOT_RADIUS = 0.05;

export interface WorldStyle {
  background: string;
  hemisphereSky: string;
  hemisphereGround: string;
  sunlight: string;
  floors: {
    baseColor: string;
    layerColors: Record<'grass' | 'parks' | 'water' | 'streets' | 'paths' | 'bridges', string>;
  };
  buildings: {
    baseColor: readonly [number, number, number];
    heightShade: readonly [number, number, number];
    tintHeight: number;
  };
  hoveredBuilding: string;
  dots: { body: string; emissive: string; glow: string };
}

export const WORLD_STYLES = {
  default: {
    background: '#dce3d5',
    hemisphereSky: '#fff8e8',
    hemisphereGround: '#718064',
    sunlight: '#fff3dc',
    floors: {
      baseColor: '#aeb99a',
      layerColors: {
        grass: '#668c52',
        parks: '#87a968',
        water: '#5791ad',
        streets: '#777b78',
        paths: '#c5b58f',
        bridges: '#66696b',
      },
    },
    buildings: { baseColor: [0.83, 0.76, 0.66], heightShade: [0.18, 0.15, 0.12], tintHeight: 15 },
    hoveredBuilding: '#ffd54f',
    dots: { body: '#ffad8f', emissive: '#ff5938', glow: '#ff694e' },
  },
  midnight: {
    background: '#17212b',
    hemisphereSky: '#9cb2c3',
    hemisphereGround: '#29353b',
    sunlight: '#c6d5e3',
    floors: {
      baseColor: '#354047',
      layerColors: {
        grass: '#48614f',
        parks: '#587653',
        water: '#315d78',
        streets: '#596168',
        paths: '#80765f',
        bridges: '#72777a',
      },
    },
    buildings: { baseColor: [0.58, 0.64, 0.68], heightShade: [0.20, 0.23, 0.25], tintHeight: 20 },
    hoveredBuilding: '#ffd166',
    dots: { body: '#ffbc8a', emissive: '#ff714f', glow: '#ff825f' },
  },
  parchment: {
    background: '#e9dfc8',
    hemisphereSky: '#fff3d7',
    hemisphereGround: '#8b8069',
    sunlight: '#fff0d0',
    floors: {
      baseColor: '#d4c6a5',
      layerColors: {
        grass: '#9ca477',
        parks: '#b3ad78',
        water: '#83a6a3',
        streets: '#a59b88',
        paths: '#c9ad7c',
        bridges: '#918b7e',
      },
    },
    buildings: { baseColor: [0.87, 0.79, 0.63], heightShade: [0.20, 0.17, 0.12], tintHeight: 18 },
    hoveredBuilding: '#d65a35',
    dots: { body: '#e87955', emissive: '#c84b31', glow: '#e46a4c' },
  },
} satisfies Record<string, WorldStyle>;

export type WorldStyleName = keyof typeof WORLD_STYLES;
/** Backwards-compatible export for the original palette, now the default preset. */
export const WORLD_STYLE = WORLD_STYLES.default;

/** Three.js renderer; the WebGL renderer frustum-culls active tile meshes automatically. */
export class World {
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly renderer: WebGPURenderer;
  readonly canvas: HTMLCanvasElement;

  private readonly tileRoot = new THREE.Group();
  private readonly tileGroups = new Map<string, RenderedTile>();
  private activeTileKeys = new Set<string>();
  private style: WorldStyle = WORLD_STYLE;
  private dotBrightness = 0;
  private readonly hemisphereLight: THREE.HemisphereLight;
  private readonly sunlight: THREE.DirectionalLight;
  private readonly buildingMaterial = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    roughness: 0.92,
    vertexColors: true,
    flatShading: true,
  });

  private readonly hoverRaycaster = new THREE.Raycaster();
  private readonly hoverPointer = new THREE.Vector2();
  private readonly hoverColor = new THREE.Color();
  private readonly dotTint = new THREE.Color();
  private dotInfectionStates = new Uint8Array();
  private readonly dotDummy = new THREE.Object3D();
  private readonly glowDummy = new THREE.Object3D();
  private dots: THREE.InstancedMesh | null = null;
  private glows: THREE.InstancedMesh | null = null;
  private dotFrame: DotFrame | null = null;
  private mapOrigin: MapOrigin = { lng: 0, lat: 0 };
  private hoveredBuilding: { tileKey: string; index: number; originalColors: Float32Array } | null = null;

  constructor(root: HTMLElement) {
    this.scene.background = new THREE.Color(this.style.background);
    this.scene.fog = new THREE.Fog(this.style.background, 275, 1320);
    this.hoverColor.set(this.style.hoveredBuilding);
    this.camera = new THREE.PerspectiveCamera(38, window.innerWidth / window.innerHeight, 0.1, 5000);
    this.renderer = new WebGPURenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.1;
    this.canvas = this.renderer.domElement;
    root.appendChild(this.canvas);

    this.hemisphereLight = new THREE.HemisphereLight(this.style.hemisphereSky, this.style.hemisphereGround, 2);
    this.sunlight = new THREE.DirectionalLight(this.style.sunlight, 2.2);
    this.sunlight.position.set(-120, 240, -150);
    this.scene.add(this.hemisphereLight, this.sunlight);
    this.scene.add(this.tileRoot);

    this.canvas.addEventListener('pointermove', this.updateBuildingHover);
    this.canvas.addEventListener('pointerleave', this.clearBuildingHover);
    this.canvas.addEventListener('pointerdown', this.clearBuildingHover);
  }

  async initialize(): Promise<void> {
    await this.renderer.init();
  }

  updateView(distance: number): void {
    this.camera.far = Math.max(5000, distance * 30);
    this.camera.updateProjectionMatrix();
    if (this.scene.fog instanceof THREE.Fog) {
      this.scene.fog.near = distance * 5;
      this.scene.fog.far = distance * 24;
    }
  }

  setMapOrigin(origin: MapOrigin): void {
    this.mapOrigin = origin;
    this.updateTilePositions();
    if (this.dotFrame) this.updateDotInstances(this.dotFrame, origin);
  }

  setStyle(style: WorldStyleName | WorldStyle): void {
    this.clearBuildingHover();
    this.style = typeof style === 'string' ? WORLD_STYLES[style] : style;
    this.scene.background = new THREE.Color(this.style.background);
    if (this.scene.fog instanceof THREE.Fog) this.scene.fog.color.set(this.style.background);
    this.hemisphereLight.color.set(this.style.hemisphereSky);
    this.hemisphereLight.groundColor.set(this.style.hemisphereGround);
    this.sunlight.color.set(this.style.sunlight);
    this.hoverColor.set(this.style.hoveredBuilding);

    for (const tile of this.tileGroups.values()) {
      const group = this.makeTileGroup(tile.data, tile.z);
      this.positionTile(tile, group);
      const buildingMesh = group.userData.buildingMesh as THREE.Mesh | undefined;
      if (buildingMesh) buildingMesh.userData.tileKey = tile.key;
      this.tileRoot.remove(tile.group);
      this.disposeTile(tile.group);
      tile.group = group;
      tile.buildingMesh = buildingMesh ?? null;
      this.tileRoot.add(group);
    }
  }

  updateDots(frame: DotFrame): void {
    this.dotFrame = frame;
    this.ensureDotMeshes(frame.count);
    this.updateDotInstances(frame, this.mapOrigin);
  }

  setDotBrightness(zoomOutFactor: number): void {
    this.dotBrightness = Math.max(0, Math.min(1, zoomOutFactor));
    if (this.dots) {
      (this.dots.material as THREE.MeshStandardMaterial).emissiveIntensity = 0.75 + this.dotBrightness * 2.25;
    }
    if (this.glows) {
      (this.glows.material as THREE.MeshBasicMaterial).opacity = 0.8 + this.dotBrightness * 0.4;
    }
  }

  resize(width: number, height: number): void {
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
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
      data: tile.data,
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
    this.renderer.render(this.scene, this.camera);
  }

  private ensureDotMeshes(count: number): void {
    if (this.dots?.count === count) return;
    if (this.dots) {
      this.scene.remove(this.dots);
      this.dots.geometry.dispose();
      const materials = Array.isArray(this.dots.material) ? this.dots.material : [this.dots.material];
      for (const material of materials) material.dispose();
    }
    if (this.glows) {
      this.scene.remove(this.glows);
      this.glows.geometry.dispose();
      const material = this.glows.material as THREE.MeshBasicMaterial;
      material.map?.dispose();
      material.dispose();
    }
    const dotMaterial = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: '#ffffff',
      emissiveIntensity: 0.75 + this.dotBrightness * 2.25,
      roughness: 0.8,
      toneMapped: false,
    });
    this.dots = new THREE.InstancedMesh(new THREE.SphereGeometry(DOT_RADIUS, 7, 5), dotMaterial, count);
    this.dotInfectionStates = new Uint8Array(count);
    this.dots.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.dots.frustumCulled = false;

    const glowGeometry = new THREE.PlaneGeometry(1, 1);
    glowGeometry.rotateX(-Math.PI / 2);
    const glowMaterial = new THREE.MeshBasicMaterial({
      map: World.makeGlowTexture(),
      color: '#ffffff',
      transparent: true,
      opacity: 0.8 + this.dotBrightness * 0.4,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    this.glows = new THREE.InstancedMesh(glowGeometry, glowMaterial, count);
    this.glows.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.glows.frustumCulled = false;
    this.glows.renderOrder = 1;
    this.scene.add(this.glows, this.dots);
  }

  private updateDotInstances(frame: DotFrame, origin: MapOrigin): void {
    if (!this.dots || !this.glows) return;
    const projectedOrigin = worldPositionFromLngLat(origin.lng, origin.lat);
    let infectionColorsChanged = false;
    for (let i = 0; i < frame.count; i += 1) {
      if (this.dotInfectionStates[i] !== frame.infected[i]) {
        this.dotInfectionStates[i] = frame.infected[i];
        this.dotTint.set(frame.infected[i] ? '#00ff00' : '#ffffff');
        this.dots.setColorAt(i, this.dotTint);
        this.glows.setColorAt(i, this.dotTint);
        infectionColorsChanged = true;
      }
      const x = frame.positions[i * 2] - projectedOrigin.x;
      const z = frame.positions[i * 2 + 1] - projectedOrigin.z;
      this.dotDummy.position.set(x, DOT_RADIUS, z);
      this.dotDummy.rotation.y = 0;
      this.dotDummy.scale.setScalar(1);
      this.dotDummy.updateMatrix();
      this.dots.setMatrixAt(i, this.dotDummy.matrix);

      this.glowDummy.position.set(x, 0.035, z);
      this.glowDummy.rotation.set(0, 0, 0);
      const glowScale = 1.2 + this.dotBrightness * 2.8;
      this.glowDummy.scale.set(glowScale, 1, glowScale);
      this.glowDummy.updateMatrix();
      this.glows.setMatrixAt(i, this.glowDummy.matrix);
    }
    this.dots.instanceMatrix.needsUpdate = true;
    this.glows.instanceMatrix.needsUpdate = true;
    if (infectionColorsChanged) {
      if (this.dots.instanceColor) this.dots.instanceColor.needsUpdate = true;
      if (this.glows.instanceColor) this.glows.instanceColor.needsUpdate = true;
    }
  }

  private static makeGlowTexture(): THREE.CanvasTexture {
    const resolution = 64;
    const canvas = document.createElement('canvas');
    canvas.width = resolution;
    canvas.height = resolution;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not create dot glow texture');
    const gradient = context.createRadialGradient(32, 32, 0, 32, 32, 32);
    gradient.addColorStop(0, 'rgba(255, 170, 130, 0.65)');
    gradient.addColorStop(0.3, 'rgba(255, 110, 75, 0.28)');
    gradient.addColorStop(1, 'rgba(255, 80, 50, 0)');
    context.fillStyle = gradient;
    context.fillRect(0, 0, resolution, resolution);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    return texture;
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
    const position = tilePosition(tile, this.mapOrigin);
    group.position.set(position.x, 0, position.z);
  }

  private makeBuildingColors(buildings: BuildingGeometryData): Float32Array {
    const colors = new Float32Array(buildings.positions.length);
    const { baseColor, heightShade, tintHeight } = this.style.buildings;
    for (let index = 0; index < buildings.heights.length; index += 1) {
      const tint = Math.min(1, buildings.heights[index] / tintHeight);
      const red = baseColor[0] - heightShade[0] * tint;
      const green = baseColor[1] - heightShade[1] * tint;
      const blue = baseColor[2] - heightShade[2] * tint;
      const start = buildings.vertexRanges[index * 2];
      const end = buildings.vertexRanges[index * 2 + 1];
      for (let vertex = start; vertex < end; vertex += 1) {
        const offset = vertex * 3;
        colors[offset] = red;
        colors[offset + 1] = green;
        colors[offset + 2] = blue;
      }
    }
    return colors;
  }

  private makeFloorTexture(decoded: DecodedTileData, span: number): THREE.Texture {
    const resolution = 512;
    const canvas = document.createElement('canvas');
    canvas.width = resolution;
    canvas.height = resolution;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not create tile floor canvas');
    context.fillStyle = this.style.floors.baseColor;
    context.fillRect(0, 0, resolution, resolution);
    for (const layer of ['grass', 'parks', 'water', 'streets', 'paths', 'bridges'] as const) {
      context.fillStyle = this.style.floors.layerColors[layer];
      for (const polygon of decoded[layer].polygons) {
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

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = Math.min(8, this.renderer.getMaxAnisotropy());
    return texture;
  }

  private makeTileGroup(decoded: DecodedTileData, zoom: number): THREE.Group {
    const group = new THREE.Group();
    const span = tileSpan(zoom);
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
      geometry.setAttribute('color', new THREE.BufferAttribute(this.makeBuildingColors(decoded.buildings), 3));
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
