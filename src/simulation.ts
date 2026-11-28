import { TypedEmitter } from 'tiny-typed-emitter';

import type { LoadedTile, WalkabilityMask } from './tiles.types.ts';
import { tileLocalPosition, type TileZoomRange, xyzFromWorldPosition } from './utils.ts';

const DEFAULT_DOT_COUNT = 10_000;
const DOT_SPEED_MIN = 0.3;
const DOT_SPEED_MAX = 0.75;
const WANDER_RADIUS = 220;
const INFECTION_RADIUS = 0.25;
const INFECTION_RATE = 0.6;
const INFECTION_CHECK_INTERVAL = 0.25;
const MAX_SIMULATION_STEP = 0.05;
const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));
export type SimulationSpeed = 1 | 2 | 4 | 8 | 16;

export interface DotFrame { positions: Float32Array; infected: Uint8Array; count: number }
export interface SimulationEvents { 'update:dots': (frame: DotFrame) => void }
interface Point { x: number; z: number }
interface WalkabilityTile { key: string; x: number; y: number; z: number; mask: WalkabilityMask }

/** Lightweight random walkers with mask-based building avoidance and spatial-hash infection. */
export class Simulation extends TypedEmitter<SimulationEvents> {
  readonly count: number;
  private readonly positions: Float32Array;
  private readonly headings: Float32Array;
  private readonly speeds: Float32Array;
  private readonly turnTimers: Float32Array;
  private readonly infected: Uint8Array;
  private readonly pendingInfections: Uint8Array;
  private readonly infectionBuckets = new Map<number, number[]>();
  private readonly walkabilityTiles = new Map<string, WalkabilityTile>();
  private tileZoomRange: TileZoomRange = { minZoom: 13, maxZoom: 14 };
  private tileZoomLevel = 14;
  private startedAt: number | null = null;
  private completedSteps = 0;
  private elapsedSimulationSeconds = 0;
  private speedScale: SimulationSpeed = 1;
  private infectionCheckTime = 0;
  private centerX = 0;
  private centerZ = 0;
  private infectedCount = 0;

  constructor(count = DEFAULT_DOT_COUNT) {
    super();
    this.count = count;
    this.positions = new Float32Array(count * 2);
    this.headings = new Float32Array(count);
    this.speeds = new Float32Array(count);
    this.turnTimers = new Float32Array(count);
    this.infected = new Uint8Array(count);
    this.pendingInfections = new Uint8Array(count);
    if (count > 0) {
      this.infected[Math.floor(Math.random() * count)] = 1;
      this.infectedCount = 1;
    }
    this.setCenter(0, 0);
  }

  get startTime(): number | null { return this.startedAt; }
  get stepCount(): number { return this.completedSteps; }
  get speed(): SimulationSpeed { return this.speedScale; }
  get elapsedSeconds(): number { return this.elapsedSimulationSeconds; }
  get infections(): number { return this.infectedCount; }

  setSpeed(speed: SimulationSpeed): void {
    this.speedScale = speed;
  }

  addRandomInfectedDots(count = 10): number {
    const susceptible: number[] = [];
    for (let id = 0; id < this.count; id += 1) {
      if (!this.infected[id]) susceptible.push(id);
    }

    const additions = Math.min(Math.max(0, Math.floor(count)), susceptible.length);
    for (let i = 0; i < additions; i += 1) {
      const selected = i + Math.floor(Math.random() * (susceptible.length - i));
      [susceptible[i], susceptible[selected]] = [susceptible[selected], susceptible[i]];
      this.infected[susceptible[i]] = 1;
    }
    if (additions > 0) {
      this.infectedCount += additions;
      this.emitDots();
    }
    return additions;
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
    this.walkabilityTiles.set(tile.key, {
      key: tile.key,
      x: tile.x,
      y: tile.y,
      z: tile.z,
      mask: tile.data.walkability,
    });
    this.relocateInvalidDots();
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

    this.infectionCheckTime += elapsed;
    while (this.infectionCheckTime >= INFECTION_CHECK_INTERVAL) {
      this.spreadInfection(INFECTION_CHECK_INTERVAL);
      this.infectionCheckTime -= INFECTION_CHECK_INTERVAL;
    }
    this.emitDots();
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

  private spreadInfection(dt: number): void {
    const cellSize = INFECTION_RADIUS;
    const gridWidth = Math.ceil((WANDER_RADIUS * 2) / cellSize) + 2;
    const gridOffset = Math.ceil(WANDER_RADIUS / cellSize) + 1;

    for (const [key, bucket] of this.infectionBuckets) {
      if (bucket.length === 0) this.infectionBuckets.delete(key);
      else bucket.length = 0;
    }

    for (let i = 0; i < this.count; i += 1) {
      const x = this.positions[i * 2] - this.centerX;
      const z = this.positions[i * 2 + 1] - this.centerZ;
      const cellX = Math.floor(x / cellSize) + gridOffset;
      const cellZ = Math.floor(z / cellSize) + gridOffset;
      const key = cellZ * gridWidth + cellX;
      let bucket = this.infectionBuckets.get(key);
      if (!bucket) {
        bucket = [];
        this.infectionBuckets.set(key, bucket);
      }
      bucket.push(i);
    }

    this.pendingInfections.fill(0);
    const radiusSquared = INFECTION_RADIUS * INFECTION_RADIUS;
    for (let i = 0; i < this.count; i += 1) {
      if (this.infected[i]) continue;
      const x = this.positions[i * 2] - this.centerX;
      const z = this.positions[i * 2 + 1] - this.centerZ;
      const cellX = Math.floor(x / cellSize) + gridOffset;
      const cellZ = Math.floor(z / cellSize) + gridOffset;
      let closeInfected = 0;

      for (let dz = -1; dz <= 1; dz += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const bucket = this.infectionBuckets.get((cellZ + dz) * gridWidth + cellX + dx);
          if (!bucket) continue;
          for (const other of bucket) {
            if (!this.infected[other]) continue;
            const offset = other * 2;
            const deltaX = this.positions[offset] - this.positions[i * 2];
            const deltaZ = this.positions[offset + 1] - this.positions[i * 2 + 1];
            if (deltaX * deltaX + deltaZ * deltaZ <= radiusSquared) closeInfected += 1;
          }
        }
      }

      if (closeInfected === 0) continue;
      const chance = 1 - Math.exp(-INFECTION_RATE * closeInfected * dt);
      if (Math.random() < chance) this.pendingInfections[i] = 1;
    }

    for (let i = 0; i < this.count; i += 1) {
      if (!this.pendingInfections[i]) continue;
      this.infected[i] = 1;
      this.infectedCount += 1;
    }
  }

  /** Per-dot emits were too CPU intensive and crashed Firefox, so emit all dots in one batch. */
  private emitDots(): void {
    this.emit('update:dots', { positions: this.positions, infected: this.infected, count: this.count });
  }
}
