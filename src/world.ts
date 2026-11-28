import * as THREE from 'three';
import { mix, uniform } from 'three/tsl';
import { MeshStandardNodeMaterial, SpriteNodeMaterial, WebGPURenderer } from 'three/webgpu';

import type { AgentModel, DotFrame } from './simulation.ts';
import type { BuildingGeometryData, DecodedTileData, LoadedTile } from './tiles.types.ts';
import { type MapOrigin, type TileCoordinate, tilePosition, tileSpan } from './utils.ts';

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
  dots: { healthy: string; infected: string };
}

type ThemePalette = {
  background: string;
  light: readonly [sky: string, ground: string, sunlight: string];
  floors: readonly [base: string, grass: string, parks: string, water: string, streets: string, paths: string, bridges: string];
  buildings: readonly [base: readonly [number, number, number], shade: readonly [number, number, number], tintHeight: number];
  hoveredBuilding: string;
  dots: readonly [healthy: string, infected: string];
};

function isLightBackground(color: string): boolean {
  const hex = color.replace('#', '');
  const red = Number.parseInt(hex.slice(0, 2), 16) / 255;
  const green = Number.parseInt(hex.slice(2, 4), 16) / 255;
  const blue = Number.parseInt(hex.slice(4, 6), 16) / 255;
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue > 0.6;
}

function makeTheme(palette: ThemePalette): WorldStyle {
  const [sky, ground, sunlight] = palette.light;
  const [baseColor, grass, parks, water, streets, paths, bridges] = palette.floors;
  const [buildingColor, heightShade, tintHeight] = palette.buildings;
  const [healthy, infected] = palette.dots;
  return {
    background: palette.background,
    hemisphereSky: sky,
    hemisphereGround: ground,
    sunlight,
    floors: { baseColor, layerColors: { grass, parks, water, streets, paths, bridges } },
    buildings: { baseColor: buildingColor, heightShade, tintHeight },
    hoveredBuilding: palette.hoveredBuilding,
    dots: { healthy, infected },
  };
}

export const WORLD_STYLES = {
  'google-maps': makeTheme({
    background: '#e9e7e2',
    light: ['#ffffff', '#b3b3b3', '#fffde7'],
    floors: ['#e5e3df', '#c9e8b5', '#d7eec9', '#a9cbe8', '#ffffff', '#f3f1ec', '#dcdad5'],
    buildings: [[0.88, 0.86, 0.82], [0.10, 0.09, 0.08], 12],
    hoveredBuilding: '#4285f4',
    dots: ['#0b57d0', '#ea4335'],
  }),
  'leaflet': makeTheme({
    background: '#f2efe9',
    light: ['#ffffff', '#c0b8a8', '#fffdf5'],
    floors: ['#f2efe9', '#b5d99c', '#cdebb0', '#aad3df', '#ffffff', '#e6dfd2', '#cfc7bb'],
    buildings: [[0.78, 0.73, 0.66], [0.13, 0.11, 0.09], 15],
    hoveredBuilding: '#f08a24',
    dots: ['#1a5fff', '#d32f2f'],
  }),
  'mapbox': makeTheme({
    background: '#101418',
    light: ['#3a4a5a', '#111820', '#8fb0cc'],
    floors: ['#151a1f', '#1a2a1e', '#223a28', '#1f3a52', '#2a333b', '#3c4a55', '#2c353d'],
    buildings: [[0.22, 0.26, 0.31], [0.06, 0.08, 0.10], 20],
    hoveredBuilding: '#45a2ff',
    dots: ['#38e8ff', '#ff5a5f'],
  }),
  'mapgl': makeTheme({
    background: '#f6f6f4',
    light: ['#ffffff', '#c8c8c8', '#ffffff'],
    floors: ['#f6f6f4', '#eef1ec', '#e8ede6', '#d4e3ed', '#ffffff', '#f0f0ee', '#e0e0dc'],
    buildings: [[0.86, 0.86, 0.85], [0.07, 0.07, 0.07], 13],
    hoveredBuilding: '#7b61ff',
    dots: ['#2f5bff', '#e02b4f'],
  }),
  'default': makeTheme({
    background: '#cfe4f2',
    light: ['#eaf6ff', '#6f8f5a', '#fff6dc'],
    floors: ['#b9c79a', '#3f9c3a', '#5fbf47', '#2f9fd6', '#8a8f8a', '#e0c98f', '#5f6a72'],
    buildings: [[0.84, 0.77, 0.66], [0.16, 0.14, 0.11], 15],
    hoveredBuilding: '#ffce3a',
    dots: ['#0088ff', '#ff2a2a'],
  }),
  'midnight': makeTheme({
    background: '#070b18',
    light: ['#4d6dff', '#0a1224', '#9fb8ff'],
    floors: ['#101a30', '#1f6b4a', '#2c8f5a', '#0b6fa8', '#26364f', '#6b5a3a', '#3a4a66'],
    buildings: [[0.40, 0.58, 0.86], [0.12, 0.18, 0.28], 22],
    hoveredBuilding: '#ff2fd0',
    dots: ['#ff2df0', '#00ff9d'],
  }),
  'parchment': makeTheme({
    background: '#f0e2c0',
    light: ['#fff3d0', '#a8854a', '#ffdb8a'],
    floors: ['#d8c39a', '#b2a552', '#cbbf5e', '#4fa3a8', '#9c8a6a', '#e0b866', '#8a7a62'],
    buildings: [[0.86, 0.74, 0.52], [0.20, 0.16, 0.10], 17],
    hoveredBuilding: '#c23a1e',
    dots: ['#1f6bff', '#ff3d00'],
  }),
  'ocean': makeTheme({
    background: '#021427',
    light: ['#38e0ff', '#064a5a', '#7ff6ff'],
    floors: ['#073b4f', '#0b8f6b', '#19c98a', '#00a9d6', '#0e4a66', '#c9b26b', '#1a5f77'],
    buildings: [[0.28, 0.60, 0.70], [0.10, 0.22, 0.30], 20],
    hoveredBuilding: '#ffe14d',
    dots: ['#9a2bff', '#b0ff00'],
  }),
  'forest': makeTheme({
    background: '#0a1f10',
    light: ['#7dff6a', '#124a22', '#c8ff8a'],
    floors: ['#14351b', '#1f8f2e', '#3fcf4a', '#1f7a6a', '#2a4a24', '#a8a04a', '#2f5530'],
    buildings: [[0.34, 0.62, 0.26], [0.10, 0.22, 0.08], 19],
    hoveredBuilding: '#fff23d',
    dots: ['#2a8bff', '#ff8a00'],
  }),
  'sunset': makeTheme({
    background: '#3a0f24',
    light: ['#ffb37a', '#6b2438', '#ff8a4d'],
    floors: ['#7a2e3c', '#a8622a', '#c9802e', '#3f6f9a', '#7a3a4a', '#ffb06b', '#8a4a52'],
    buildings: [[0.92, 0.44, 0.26], [0.20, 0.08, 0.06], 16],
    hoveredBuilding: '#fff36b',
    dots: ['#7dff00', '#a02bff'],
  }),
  'rose': makeTheme({
    background: '#2a0b22',
    light: ['#ffb3e6', '#5a1f4a', '#ff9ad6'],
    floors: ['#5f1f4d', '#a82a6b', '#d63a8a', '#3f6fae', '#6b2a5a', '#ff9ac9', '#7a3a68'],
    buildings: [[0.92, 0.40, 0.66], [0.16, 0.06, 0.12], 17],
    hoveredBuilding: '#5affd4',
    dots: ['#ffe600', '#2a6bff'],
  }),
  'arctic': makeTheme({
    background: '#dff4ff',
    light: ['#ffffff', '#5f8fa8', '#e0ffff'],
    floors: ['#cfe8f0', '#8fd8c0', '#b0e8a0', '#3fb6e0', '#9fb8c4', '#ffe9b0', '#7f9fb0'],
    buildings: [[0.70, 0.88, 0.98], [0.10, 0.16, 0.20], 22],
    hoveredBuilding: '#ff4d6b',
    dots: ['#7a2bff', '#ff6a00'],
  }),
  'desert': makeTheme({
    background: '#f2d69a',
    light: ['#fff0b0', '#b06a2a', '#ffd27a'],
    floors: ['#dbaa5a', '#a89a3a', '#c8b03a', '#2fb0a8', '#a88a5a', '#ffcf6b', '#8a7a5a'],
    buildings: [[0.88, 0.64, 0.34], [0.18, 0.10, 0.05], 18],
    hoveredBuilding: '#00b894',
    dots: ['#0066ff', '#ff2d00'],
  }),
  'cyberpunk': makeTheme({
    background: '#0a0018',
    light: ['#c77dff', '#2a0a4a', '#ff6bf0'],
    floors: ['#1a0a33', '#2a8a5a', '#3aa86a', '#0a6fae', '#3a1a5a', '#b06b8a', '#2a1a4a'],
    buildings: [[0.62, 0.20, 0.92], [0.16, 0.04, 0.30], 24],
    hoveredBuilding: '#39ff14',
    dots: ['#ff2d2d', '#00e5ff'],
  }),
  'slate': makeTheme({
    background: '#11161c',
    light: ['#8fb8ff', '#2a3440', '#cfe0ff'],
    floors: ['#2a343e', '#2f6b52', '#3f8a5a', '#2f6fa8', '#3a4856', '#8a8270', '#4a5a68'],
    buildings: [[0.52, 0.60, 0.70], [0.14, 0.16, 0.20], 21],
    hoveredBuilding: '#ffb020',
    dots: ['#ff2df0', '#00ff9d'],
  }),
  'copper': makeTheme({
    background: '#1f0d0a',
    light: ['#ff9a5a', '#4a1f14', '#ffb06b'],
    floors: ['#4a2418', '#4a6b2a', '#6a8a3a', '#2a7a8a', '#5a3222', '#ffb060', '#6a3a2a'],
    buildings: [[0.95, 0.50, 0.20], [0.22, 0.08, 0.03], 18],
    hoveredBuilding: '#3dffd4',
    dots: ['#7dff00', '#a02bff'],
  }),
  'emerald': makeTheme({
    background: '#031a12',
    light: ['#4dffb0', '#0a3a2a', '#a0ffd0'],
    floors: ['#0a3326', '#0f8a5a', '#1fc07a', '#1f8fa8', '#124a3a', '#d4b84a', '#1a5a48'],
    buildings: [[0.18, 0.78, 0.52], [0.08, 0.26, 0.16], 21],
    hoveredBuilding: '#ffd23d',
    dots: ['#2a8bff', '#ffe600'],
  }),
  'vaporwave': makeTheme({
    background: '#1a0a2a',
    light: ['#ff9ad6', '#3a1a5a', '#b0e0ff'],
    floors: ['#3a1a5a', '#6a2a8a', '#8a3aa8', '#2a8ad6', '#4a2a6a', '#ffb0e0', '#4a2a5a'],
    buildings: [[0.80, 0.42, 0.88], [0.14, 0.06, 0.18], 22],
    hoveredBuilding: '#7dffea',
    dots: ['#ff5a00', '#00e5ff'],
  }),
  'toxic': makeTheme({
    background: '#050a04',
    light: ['#a8ff2a', '#0a1f06', '#d4ff6a'],
    floors: ['#0f1f0a', '#2a7a10', '#4aa81a', '#1a6a4a', '#22331a', '#8a8a3a', '#2a3a20'],
    buildings: [[0.40, 0.92, 0.08], [0.10, 0.28, 0.01], 20],
    hoveredBuilding: '#ff2a5a',
    dots: ['#00e5ff', '#ff2d2d'],
  }),
  'inferno': makeTheme({
    background: '#1a0402',
    light: ['#ff6a2a', '#3a0a04', '#ffb04a'],
    floors: ['#2a0804', '#6a1a06', '#8a2a0a', '#6a2a1a', '#3a1208', '#ff8a3a', '#4a160a'],
    buildings: [[0.95, 0.28, 0.06], [0.18, 0.05, 0.01], 18],
    hoveredBuilding: '#ffe14d',
    dots: ['#7dff00', '#a02bff'],
  }),
  'candy': makeTheme({
    background: '#ffe6f2',
    light: ['#ffffff', '#ff9ac9', '#fff0d0'],
    floors: ['#ffd6e8', '#7ae09a', '#a8f0b0', '#6ad0ff', '#e0b0d0', '#ffd47a', '#d0a0c0'],
    buildings: [[0.98, 0.70, 0.84], [0.10, 0.08, 0.10], 16],
    hoveredBuilding: '#ff2a6a',
    dots: ['#7a2bff', '#ff5a00'],
  }),
  'matrix': makeTheme({
    background: '#000a00',
    light: ['#00ff66', '#002a12', '#7aff9a'],
    floors: ['#001a0a', '#005a1a', '#008a2a', '#00a07a', '#003a1a', '#00c04a', '#004a22'],
    buildings: [[0.04, 0.88, 0.24], [0.01, 0.28, 0.09], 22],
    hoveredBuilding: '#ffffff',
    dots: ['#2a8bff', '#ffe600'],
  }),
  'ultraviolet': makeTheme({
    background: '#0a0218',
    light: ['#9a5aff', '#1a0a3a', '#c9a0ff'],
    floors: ['#150830', '#3a1a6a', '#5a2a8a', '#2a3aae', '#1f0e42', '#7a5ab0', '#2a1650'],
    buildings: [[0.55, 0.28, 0.96], [0.12, 0.05, 0.30], 24],
    hoveredBuilding: '#39ff14',
    dots: ['#ff2d2d', '#00e5ff'],
  }),
} satisfies Record<string, WorldStyle>;

export type WorldStyleName = keyof typeof WORLD_STYLES;
/** Default palette used by new World instances. */
export const WORLD_STYLE = WORLD_STYLES.midnight;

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
  private readonly buildingMaterial = new MeshStandardNodeMaterial({
    color: '#ffffff',
    roughness: 0.92,
    vertexColors: true,
    flatShading: true,
  });

  private readonly hoverRaycaster = new THREE.Raycaster();
  private readonly hoverPointer = new THREE.Vector2();
  private readonly hoverColor = new THREE.Color();
  private agentDots: THREE.Sprite | null = null;
  private agentGlows: THREE.Sprite | null = null;
  private readonly glowScale = uniform(new THREE.Vector2(1.2, 1.2));
  private readonly healthyColor = uniform(new THREE.Vector3(1, 1, 1));
  private readonly infectedColor = uniform(new THREE.Vector3(0, 1, 0));
  private readonly dotTint = new THREE.Color();
  private readonly dotDummy = new THREE.Object3D();
  private readonly glowDummy = new THREE.Object3D();
  private dotInfectionStates = new Uint8Array();
  private dotColorsDirty = true;
  private dots: THREE.InstancedMesh | null = null;
  private glows: THREE.InstancedMesh | null = null;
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
    this.updateDotColors();
    this.updateDotBlending();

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

  /** Renders the GPU-resident agents straight from the simulation's storage buffers. */
  setAgentModel(model: AgentModel | null): void {
    this.disposeAgentDots();
    this.disposeDotMeshes();
    if (!model) return;

    const dotMaterial = new SpriteNodeMaterial();
    dotMaterial.positionNode = model.position;
    dotMaterial.colorNode = mix(this.healthyColor, this.infectedColor, model.infection);
    dotMaterial.scaleNode = uniform(new THREE.Vector2(DOT_RADIUS * 2, DOT_RADIUS * 2));
    dotMaterial.transparent = true;
    dotMaterial.toneMapped = false;
    this.agentDots = new THREE.Sprite(dotMaterial);
    this.agentDots.count = model.count;
    this.agentDots.frustumCulled = false;

    const glowMaterial = new SpriteNodeMaterial({ map: World.makeGlowTexture() });
    glowMaterial.positionNode = model.position;
    glowMaterial.colorNode = mix(this.healthyColor, this.infectedColor, model.infection);
    glowMaterial.scaleNode = this.glowScale;
    glowMaterial.transparent = true;
    glowMaterial.depthWrite = false;
    glowMaterial.blending = isLightBackground(this.style.background) ? THREE.NormalBlending : THREE.AdditiveBlending;
    glowMaterial.toneMapped = false;
    this.agentGlows = new THREE.Sprite(glowMaterial);
    this.agentGlows.count = model.count;
    this.agentGlows.frustumCulled = false;
    this.agentGlows.renderOrder = 1;

    this.setDotBrightness(this.dotBrightness);
    this.scene.add(this.agentGlows, this.agentDots);
  }

  /** Renders a CPU simulation snapshot with instanced meshes. */
  updateDots(frame: DotFrame): void {
    this.disposeAgentDots();
    this.ensureDotMeshes(frame.count);
    this.updateDotInstances(frame);
  }

  setDotBrightness(zoomOutFactor: number): void {
    this.dotBrightness = Math.max(0, Math.min(1, zoomOutFactor));
    this.glowScale.value.setScalar(1.2 + this.dotBrightness * 2.8);
    if (this.dots) (this.dots.material as THREE.MeshBasicMaterial).color.setScalar(0.7 + this.dotBrightness * 0.3);
    if (this.glows) (this.glows.material as THREE.MeshBasicMaterial).opacity = 0.8 + this.dotBrightness * 0.4;
  }

  private disposeAgentDots(): void {
    if (this.agentDots) {
      this.scene.remove(this.agentDots);
      (this.agentDots.material as THREE.Material).dispose();
      this.agentDots = null;
    }
    if (this.agentGlows) {
      this.scene.remove(this.agentGlows);
      const material = this.agentGlows.material as SpriteNodeMaterial;
      material.map?.dispose();
      material.dispose();
      this.agentGlows = null;
    }
  }

  private disposeDotMeshes(): void {
    if (this.dots) {
      this.scene.remove(this.dots);
      this.dots.geometry.dispose();
      (this.dots.material as THREE.Material).dispose();
      this.dots = null;
    }
    if (this.glows) {
      this.scene.remove(this.glows);
      this.glows.geometry.dispose();
      const material = this.glows.material as THREE.MeshBasicMaterial;
      material.map?.dispose();
      material.dispose();
      this.glows = null;
    }
  }

  private ensureDotMeshes(count: number): void {
    if (this.dots?.count === count) return;
    this.disposeDotMeshes();
    const dotMaterial = new THREE.MeshBasicMaterial({ color: '#ffffff', toneMapped: false });
    dotMaterial.color.setScalar(0.7 + this.dotBrightness * 0.3);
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
      blending: isLightBackground(this.style.background) ? THREE.NormalBlending : THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    this.glows = new THREE.InstancedMesh(glowGeometry, glowMaterial, count);
    this.glows.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.glows.frustumCulled = false;
    this.glows.renderOrder = 1;
    this.scene.add(this.glows, this.dots);
    this.dotColorsDirty = true;
  }

  private updateDotInstances(frame: DotFrame): void {
    if (!this.dots || !this.glows) return;
    const { healthy, infected } = this.style.dots;
    const glowScale = 1.2 + this.dotBrightness * 2.8;
    let colorsChanged = false;
    for (let i = 0; i < frame.count; i += 1) {
      if (this.dotColorsDirty || this.dotInfectionStates[i] !== frame.infected[i]) {
        this.dotInfectionStates[i] = frame.infected[i];
        this.dotTint.set(frame.infected[i] ? infected : healthy);
        this.dots.setColorAt(i, this.dotTint);
        this.glows.setColorAt(i, this.dotTint);
        colorsChanged = true;
      }
      const x = frame.positions[i * 2];
      const z = frame.positions[i * 2 + 1];
      this.dotDummy.position.set(x, DOT_RADIUS, z);
      this.dotDummy.updateMatrix();
      this.dots.setMatrixAt(i, this.dotDummy.matrix);

      this.glowDummy.position.set(x, 0.035, z);
      this.glowDummy.scale.set(glowScale, 1, glowScale);
      this.glowDummy.updateMatrix();
      this.glows.setMatrixAt(i, this.glowDummy.matrix);
    }
    this.dotColorsDirty = false;
    this.dots.instanceMatrix.needsUpdate = true;
    this.glows.instanceMatrix.needsUpdate = true;
    if (colorsChanged) {
      if (this.dots.instanceColor) this.dots.instanceColor.needsUpdate = true;
      if (this.glows.instanceColor) this.glows.instanceColor.needsUpdate = true;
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

  private updateDotColors(): void {
    const healthy = new THREE.Color(this.style.dots.healthy);
    const infected = new THREE.Color(this.style.dots.infected);
    this.healthyColor.value.set(healthy.r, healthy.g, healthy.b);
    this.infectedColor.value.set(infected.r, infected.g, infected.b);
    this.dotColorsDirty = true;
  }

  private updateDotBlending(): void {
    const blending = isLightBackground(this.style.background) ? THREE.NormalBlending : THREE.AdditiveBlending;
    if (this.glows) {
      const material = this.glows.material as THREE.MeshBasicMaterial;
      material.blending = blending;
      material.needsUpdate = true;
    }
    if (!this.agentGlows) return;
    const material = this.agentGlows.material as SpriteNodeMaterial;
    material.blending = blending;
    material.needsUpdate = true;
  }

  private static makeGlowTexture(): THREE.CanvasTexture {
    const resolution = 64;
    const canvas = document.createElement('canvas');
    canvas.width = resolution;
    canvas.height = resolution;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not create dot glow texture');
    const gradient = context.createRadialGradient(32, 32, 0, 32, 32, 32);
    gradient.addColorStop(0, 'rgba(255, 255, 255, 0.65)');
    gradient.addColorStop(0.3, 'rgba(255, 255, 255, 0.28)');
    gradient.addColorStop(1, 'rgba(255, 255, 255, 0)');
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
    const groundMaterial = new MeshStandardNodeMaterial({ map: this.makeFloorTexture(decoded, span), roughness: 1 });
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
