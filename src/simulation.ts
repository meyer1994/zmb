import * as THREE from 'three';
import type { CameraPosition } from './camera.ts';
import { tileLocalPosition, tileZoomFromDistance, xyzFromGamePosition, type TileZoomRange } from './utils.ts';
import type { LoadedTile, WalkabilityMask } from './tiles.ts';

const DEFAULT_DOT_COUNT = 1000;
const DOT_RADIUS = 0.22;
const DOT_SPEED_MIN = 0.3;
const DOT_SPEED_MAX = 0.75;
const WANDER_RADIUS = 220;
const MAX_SIMULATION_STEP = 0.05;
export type SimulationSpeed = 1 | 2 | 4 | 8 | 16;

interface Point { x: number; z: number }
interface WalkabilityTile { key: string; x: number; y: number; z: number; mask: WalkabilityMask }

/** 1,000 wandering ground dots that avoid streamed building footprints and water. */
export class Simulation {
  readonly count: number;
  private readonly dots: THREE.InstancedMesh;
  private readonly glows: THREE.InstancedMesh;
  private readonly dummy = new THREE.Object3D();
  private readonly glowDummy = new THREE.Object3D();
  private readonly positions: Float32Array;
  private readonly headings: Float32Array;
  private readonly speeds: Float32Array;
  private readonly turnTimers: Float32Array;
  private readonly walkabilityTiles = new Map<string, WalkabilityTile>();
  private tileZoomRange: TileZoomRange = { minZoom: 13, maxZoom: 14 };
  private startedAt: number | null = null;
  private completedSteps = 0;
  private elapsedSimulationSeconds = 0;
  private speedScale: SimulationSpeed = 1;
  private centerX = 0;
  private centerZ = 0;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly camera: {
      position: Readonly<CameraPosition>;
      camera: THREE.PerspectiveCamera;
    },
    count = DEFAULT_DOT_COUNT,
  ) {
    this.count = count;
    this.positions = new Float32Array(count * 2);
    this.headings = new Float32Array(count);
    this.speeds = new Float32Array(count);
    this.turnTimers = new Float32Array(count);
    const dotMaterial = new THREE.MeshStandardMaterial({
      color: '#ffad8f',
      emissive: '#ff5938',
      emissiveIntensity: 0.75,
      roughness: 0.8,
      toneMapped: false,
    });
    this.dots = new THREE.InstancedMesh(new THREE.SphereGeometry(DOT_RADIUS, 7, 5), dotMaterial, count);
    this.dots.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.dots.frustumCulled = false;

    const glowGeometry = new THREE.PlaneGeometry(1, 1);
    glowGeometry.rotateX(-Math.PI / 2);
    const glowMaterial = new THREE.MeshBasicMaterial({
      map: Simulation.makeGlowTexture(),
      color: '#ff694e',
      transparent: true,
      opacity: 0.8,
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
    this.setCenter(this.camera.position.x, this.camera.position.z);
  }

  /** Monotonic start timestamp in milliseconds, or null until started. */
  get startTime(): number | null { return this.startedAt; }
  get stepCount(): number { return this.completedSteps; }
  get speed(): SimulationSpeed { return this.speedScale; }
  get elapsedSeconds(): number { return this.elapsedSimulationSeconds; }

  setSpeed(speed: SimulationSpeed): void {
    this.speedScale = speed;
  }

  setTileZoomRange(range: TileZoomRange): void {
    this.tileZoomRange = range;
    this.relocateInvalidDots();
  }

  start(): void {
    if (this.startedAt === null) this.startedAt = performance.now();
  }

  /** Recenter and respawn the crowd when jumping to another game-space position. */
  setCenter(x: number, z: number): void {
    this.centerX = x;
    this.centerZ = z;
    for (let i = 0; i < this.count; i += 1) {
      const position = this.findValidSpawnPosition();
      this.positions[i * 2] = position.x;
      this.positions[i * 2 + 1] = position.z;
      this.headings[i] = Math.random() * Math.PI * 2;
      this.speeds[i] = DOT_SPEED_MIN + Math.random() * (DOT_SPEED_MAX - DOT_SPEED_MIN);
      this.turnTimers[i] = Math.random() * 2;
    }
    this.updateInstances();
  }

  setActiveTileKeys(keys: Iterable<string>): void {
    const activeKeys = new Set(keys);
    for (const key of this.walkabilityTiles.keys()) {
      if (!activeKeys.has(key)) this.walkabilityTiles.delete(key);
    }
  }

  addTile(tile: LoadedTile): void {
    if (this.walkabilityTiles.has(tile.key)) return;
    this.walkabilityTiles.set(tile.key, { key: tile.key, x: tile.x, y: tile.y, z: tile.z, mask: tile.data.walkability });
    this.relocateInvalidDots();
  }

  private relocateInvalidDots(): void {
    let moved = false;
    for (let i = 0; i < this.count; i += 1) {
      const p = i * 2;
      if (this.isValidPosition(this.positions[p], this.positions[p + 1])) continue;
      const position = this.findValidSpawnPosition();
      this.positions[p] = position.x;
      this.positions[p + 1] = position.z;
      moved = true;
    }
    if (moved) this.updateInstances();
  }

  private findValidSpawnPosition(): Point {
    for (let attempt = 0; attempt < 128; attempt += 1) {
      const angle = Math.random() * Math.PI * 2;
      const radius = Math.sqrt(Math.random()) * WANDER_RADIUS;
      const candidate = { x: this.centerX + Math.cos(angle) * radius, z: this.centerZ + Math.sin(angle) * radius };
      if (this.isValidPosition(candidate.x, candidate.z)) return candidate;
    }

    const spacing = 8;
    for (let radius = 0; radius <= WANDER_RADIUS; radius += spacing) {
      const samples = Math.max(8, Math.ceil((Math.PI * 2 * radius) / spacing));
      for (let sample = 0; sample < samples; sample += 1) {
        const angle = (sample / samples) * Math.PI * 2;
        const x = this.centerX + Math.cos(angle) * radius;
        const z = this.centerZ + Math.sin(angle) * radius;
        if (this.isValidPosition(x, z)) return { x, z };
      }
    }

    return { x: this.centerX, z: this.centerZ };
  }

  private isValidPosition(x: number, z: number): boolean {
    const currentZoom = tileZoomFromDistance(this.camera.position.y, this.camera.camera.fov, this.tileZoomRange);
    const fallbackZoom = currentZoom === this.tileZoomRange.minZoom
      ? this.tileZoomRange.maxZoom
      : currentZoom - 1;
    for (const zoom of [currentZoom, fallbackZoom]) {
      const tileCoordinate = xyzFromGamePosition(x, z, zoom);
      const tile = this.walkabilityTiles.get(`${zoom}/${tileCoordinate.x}/${tileCoordinate.y}`);
      if (!tile) continue;
      const local = tileLocalPosition(x, z, tile);
      const resolution = tile.mask.resolution;
      const cellX = THREE.MathUtils.clamp(Math.floor(local.x * resolution), 0, resolution - 1);
      const cellY = THREE.MathUtils.clamp(Math.floor(local.z * resolution), 0, resolution - 1);
      const index = cellY * resolution + cellX;
      return (tile.mask.blocked[index >>> 3] & (1 << (index & 7))) === 0;
    }
    return true;
  }

  tick(dt: number): void {
    this.start();
    this.completedSteps += 1;
    const elapsed = Math.min(Math.max(dt, 0), MAX_SIMULATION_STEP) * this.speedScale;
    this.elapsedSimulationSeconds += elapsed;
    if (elapsed <= 0) return;

    const substeps = Math.ceil(elapsed / MAX_SIMULATION_STEP);
    const step = elapsed / substeps;
    for (let substep = 0; substep < substeps; substep += 1) this.advanceAgents(step);
    this.updateInstances();
  }

  private advanceAgents(step: number): void {
    for (let i = 0; i < this.count; i += 1) {
      const p = i * 2;
      this.turnTimers[i] -= step;
      if (this.turnTimers[i] <= 0) {
        this.headings[i] += (Math.random() - 0.5) * 1.8;
        this.turnTimers[i] = 0.5 + Math.random() * 2;
      }

      const currentX = this.positions[p];
      const currentZ = this.positions[p + 1];
      let nextX = currentX + Math.cos(this.headings[i]) * this.speeds[i] * step;
      let nextZ = currentZ + Math.sin(this.headings[i]) * this.speeds[i] * step;
      const dx = nextX - this.centerX;
      const dz = nextZ - this.centerZ;
      if (dx * dx + dz * dz > WANDER_RADIUS * WANDER_RADIUS) {
        this.headings[i] = Math.atan2(-dz, -dx) + (Math.random() - 0.5) * 0.7;
        nextX = currentX + Math.cos(this.headings[i]) * this.speeds[i] * step;
        nextZ = currentZ + Math.sin(this.headings[i]) * this.speeds[i] * step;
      }

      if (this.isValidPosition(nextX, nextZ)) {
        this.positions[p] = nextX;
        this.positions[p + 1] = nextZ;
      } else {
        this.headings[i] += Math.PI * (0.55 + Math.random() * 0.4);
        this.turnTimers[i] = 0.25 + Math.random() * 0.5;
      }
    }
  }

  private updateInstances(): void {
    const originX = this.camera.position.x;
    const originZ = this.camera.position.z;
    for (let i = 0; i < this.count; i += 1) {
      const x = this.positions[i * 2] - originX;
      const z = this.positions[i * 2 + 1] - originZ;
      this.dummy.position.set(x, DOT_RADIUS, z);
      this.dummy.rotation.y = this.headings[i];
      this.dummy.scale.setScalar(1);
      this.dummy.updateMatrix();
      this.dots.setMatrixAt(i, this.dummy.matrix);

      this.glowDummy.position.set(x, 0.035, z);
      this.glowDummy.rotation.set(0, 0, 0);
      this.glowDummy.scale.set(2.4, 1, 2.4);
      this.glowDummy.updateMatrix();
      this.glows.setMatrixAt(i, this.glowDummy.matrix);
    }
    this.dots.instanceMatrix.needsUpdate = true;
    this.glows.instanceMatrix.needsUpdate = true;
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
}
