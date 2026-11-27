import { TypedEmitter } from 'tiny-typed-emitter';

import type { LoadedTile, WalkabilityMask } from './tiles.types.ts';
import { tileLocalPosition, type TileZoomRange, xyzFromWorldPosition } from './utils.ts';

const DEFAULT_DOT_COUNT = 1000;
const DOT_SPEED_MIN = 0.3;
const DOT_SPEED_MAX = 0.75;
const WANDER_RADIUS = 220;
const MAX_SIMULATION_STEP = 0.05;
const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));
export type SimulationSpeed = 1 | 2 | 4 | 8 | 16;

export interface DotFrame { positions: Float32Array; count: number }
export interface SimulationEvents { 'update:dot': (frame: DotFrame) => void }
interface Point { x: number; z: number }
interface WalkabilityTile { key: string; x: number; y: number; z: number; mask: WalkabilityMask }

/** 1,000 wandering ground dots that avoid streamed building footprints and water. */
export class Simulation extends TypedEmitter<SimulationEvents> {
  readonly count: number;
  private readonly positions: Float32Array;
  private readonly headings: Float32Array;
  private readonly speeds: Float32Array;
  private readonly turnTimers: Float32Array;
  private readonly walkabilityTiles = new Map<string, WalkabilityTile>();
  private tileZoomRange: TileZoomRange = { minZoom: 13, maxZoom: 14 };
  private tileZoomLevel = 14;
  private startedAt: number | null = null;
  private completedSteps = 0;
  private elapsedSimulationSeconds = 0;
  private speedScale: SimulationSpeed = 1;
  private centerX = 0;
  private centerZ = 0;

  constructor(count = DEFAULT_DOT_COUNT) {
    super();
    this.count = count;
    this.positions = new Float32Array(count * 2);
    this.headings = new Float32Array(count);
    this.speeds = new Float32Array(count);
    this.turnTimers = new Float32Array(count);
    this.setCenter(0, 0);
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
    this.setTileZoom(this.tileZoomLevel);
  }

  setTileZoom(zoom: number): void {
    const nextZoom = clamp(Math.floor(zoom), this.tileZoomRange.minZoom, this.tileZoomRange.maxZoom);
    if (nextZoom === this.tileZoomLevel) return;
    this.tileZoomLevel = nextZoom;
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
    this.emitDots();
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
    if (moved) this.emitDots();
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
    const currentZoom = this.tileZoomLevel;
    const fallbackZoom = currentZoom === this.tileZoomRange.minZoom
      ? this.tileZoomRange.maxZoom
      : currentZoom - 1;
    for (const zoom of [currentZoom, fallbackZoom]) {
      const tileCoordinate = xyzFromWorldPosition(x, z, zoom);
      const tile = this.walkabilityTiles.get(`${zoom}/${tileCoordinate.x}/${tileCoordinate.y}`);
      if (!tile) continue;
      const local = tileLocalPosition(x, z, tile);
      const resolution = tile.mask.resolution;
      const cellX = clamp(Math.floor(local.x * resolution), 0, resolution - 1);
      const cellY = clamp(Math.floor(local.z * resolution), 0, resolution - 1);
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
    this.emitDots();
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

  private emitDots(): void {
    this.emit('update:dot', { positions: this.positions, count: this.count });
  }
}
