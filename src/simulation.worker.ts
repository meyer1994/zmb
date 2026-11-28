import { DEFAULT_SIMULATION_SETTINGS, SIMULATION_SETTING_RANGES } from './simulation.settings.ts';
import type { WalkabilityMask } from './tiles.types.ts';
import { tileLocalPosition, type TileZoomRange, xyzFromWorldPosition } from './utils.ts';

const DOT_SPEED_MIN = 0.6;
const DOT_SPEED_MAX = 1.5;
const WANDER_RADIUS = 220;
const INFECTION_GRID_CELL_SIZE = DEFAULT_SIMULATION_SETTINGS.infectionRadius;
const INFECTION_CHECK_INTERVAL = 0.25;
const MAX_SIMULATION_STEP = 0.05;
const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));
interface DotFrame { positions: Float32Array; infected: Uint8Array; count: number; infectedCount: number; stepCount: number; elapsedSeconds: number }
interface SimulationTile { key: string; x: number; y: number; z: number; mask: WalkabilityMask }
interface Point { x: number; z: number }
interface WalkabilityTile { key: string; x: number; y: number; z: number; mask: WalkabilityMask }

/** Lightweight random walkers with mask-based building avoidance and spatial-hash infection. */
class SimulationRuntime {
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
  private agentSpeed: number = DEFAULT_SIMULATION_SETTINGS.agentSpeed;
  private infectionRadius: number = DEFAULT_SIMULATION_SETTINGS.infectionRadius;
  private infectionRate: number = DEFAULT_SIMULATION_SETTINGS.infectionRate;
  private initialInfectedCount: number = DEFAULT_SIMULATION_SETTINGS.initialInfectedCount;
  private infectionCheckTime = 0;
  private centerX = 0;
  private centerZ = 0;
  private infectedCount = 0;
  private readonly postFrame: (frame: DotFrame) => void;

  constructor(count: number, postFrame: (frame: DotFrame) => void, initialInfectedCount: number = DEFAULT_SIMULATION_SETTINGS.initialInfectedCount) {
    this.postFrame = postFrame;
    this.count = count;
    this.positions = new Float32Array(count * 2);
    this.headings = new Float32Array(count);
    this.speeds = new Float32Array(count);
    this.turnTimers = new Float32Array(count);
    this.infected = new Uint8Array(count);
    this.pendingInfections = new Uint8Array(count);
    this.setInitialInfectedCount(initialInfectedCount);
    this.seedInitialInfections();
    this.setCenter(0, 0);
  }

  get startTime(): number | null { return this.startedAt; }
  get stepCount(): number { return this.completedSteps; }
  get elapsedSeconds(): number { return this.elapsedSimulationSeconds; }
  get infections(): number { return this.infectedCount; }

  setAgentSpeed(speed: number): void {
    this.agentSpeed = speed;
  }

  setInfectionRadius(radius: number): void {
    this.infectionRadius = clamp(radius, SIMULATION_SETTING_RANGES.infectionRadius.min, SIMULATION_SETTING_RANGES.infectionRadius.max);
  }

  setInfectionRate(rate: number): void {
    this.infectionRate = clamp(rate, SIMULATION_SETTING_RANGES.infectionRate.min, SIMULATION_SETTING_RANGES.infectionRate.max);
  }

  setInitialInfectedCount(count: number): void {
    this.initialInfectedCount = clamp(
      Math.floor(count),
      SIMULATION_SETTING_RANGES.initialInfectedCount.min,
      SIMULATION_SETTING_RANGES.initialInfectedCount.max,
    );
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
    this.resetPositions();
    this.emitDots();
  }

  reset(x: number, z: number): void {
    this.centerX = x;
    this.centerZ = z;
    this.resetPositions();
    this.infected.fill(0);
    this.pendingInfections.fill(0);
    this.infectionBuckets.clear();
    this.seedInitialInfections();
    this.infectionCheckTime = 0;
    this.completedSteps = 0;
    this.elapsedSimulationSeconds = 0;
    if (this.startedAt !== null) this.startedAt = performance.now();
    this.emitDots();
  }

  setActiveTileKeys(keys: Iterable<string>): void {
    const activeKeys = new Set(keys);
    for (const key of this.walkabilityTiles.keys()) {
      if (!activeKeys.has(key)) this.walkabilityTiles.delete(key);
    }
  }

  addTile(tile: SimulationTile): void {
    if (this.walkabilityTiles.has(tile.key)) return;
    this.walkabilityTiles.set(tile.key, {
      key: tile.key,
      x: tile.x,
      y: tile.y,
      z: tile.z,
      mask: tile.mask,
    });
    this.relocateInvalidDots();
  }

  tick(dt: number): void {
    this.start();
    this.completedSteps += 1;
    const elapsed = Math.min(Math.max(dt, 0), MAX_SIMULATION_STEP);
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

  private seedInitialInfections(): void {
    this.infectedCount = 0;
    const target = Math.min(this.count, this.initialInfectedCount);
    while (this.infectedCount < target) {
      const index = Math.floor(Math.random() * this.count);
      if (this.infected[index]) continue;
      this.infected[index] = 1;
      this.infectedCount += 1;
    }
  }

  private resetPositions(): void {
    for (let i = 0; i < this.count; i += 1) {
      const position = this.findValidSpawnPosition();
      this.positions[i * 2] = position.x;
      this.positions[i * 2 + 1] = position.z;
      this.headings[i] = Math.random() * Math.PI * 2;
      this.speeds[i] = DOT_SPEED_MIN + Math.random() * (DOT_SPEED_MAX - DOT_SPEED_MIN);
      this.turnTimers[i] = Math.random() * 2;
    }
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
      let nextX = currentX + Math.cos(this.headings[i]) * this.speeds[i] * this.agentSpeed * step;
      let nextZ = currentZ + Math.sin(this.headings[i]) * this.speeds[i] * this.agentSpeed * step;
      const dx = nextX - this.centerX;
      const dz = nextZ - this.centerZ;
      if (dx * dx + dz * dz > WANDER_RADIUS * WANDER_RADIUS) {
        this.headings[i] = Math.atan2(-dz, -dx) + (Math.random() - 0.5) * 0.7;
        nextX = currentX + Math.cos(this.headings[i]) * this.speeds[i] * this.agentSpeed * step;
        nextZ = currentZ + Math.sin(this.headings[i]) * this.speeds[i] * this.agentSpeed * step;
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
    const cellSize = INFECTION_GRID_CELL_SIZE;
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
    const radiusSquared = this.infectionRadius * this.infectionRadius;
    const searchRadius = Math.ceil(this.infectionRadius / cellSize);
    for (let i = 0; i < this.count; i += 1) {
      if (this.infected[i]) continue;
      const x = this.positions[i * 2] - this.centerX;
      const z = this.positions[i * 2 + 1] - this.centerZ;
      const cellX = Math.floor(x / cellSize) + gridOffset;
      const cellZ = Math.floor(z / cellSize) + gridOffset;
      let closeInfected = 0;

      for (let dz = -searchRadius; dz <= searchRadius; dz += 1) {
        for (let dx = -searchRadius; dx <= searchRadius; dx += 1) {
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
      const chance = 1 - Math.exp(-this.infectionRate * closeInfected * dt);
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
    this.postFrame({
      positions: this.positions,
      infected: this.infected,
      count: this.count,
      infectedCount: this.infectedCount,
      stepCount: this.completedSteps,
      elapsedSeconds: this.elapsedSimulationSeconds,
    });
  }
}

type WorkerCommand =
  | { type: 'initialize'; count: number; initialInfectedCount: number }
  | { type: 'start' }
  | { type: 'stop' }
  | { type: 'set-agent-speed'; speed: number }
  | { type: 'set-infection-radius'; radius: number }
  | { type: 'set-infection-rate'; rate: number }
  | { type: 'set-initial-infected-count'; count: number }
  | { type: 'set-center'; x: number; z: number }
  | { type: 'reset'; x: number; z: number }
  | { type: 'set-zoom-range'; range: TileZoomRange }
  | { type: 'set-zoom'; zoom: number }
  | { type: 'set-active-tiles'; keys: string[] }
  | { type: 'add-tile'; tile: SimulationTile }
  | { type: 'add-infected'; count: number }
  | { type: 'frame-consumed' };

type WorkerEvent =
  | { type: 'initialized' }
  | { type: 'frame'; frame: DotFrame }
  | { type: 'error'; message: string };

const workerScope = self as unknown as {
  addEventListener(type: 'message', listener: (event: MessageEvent<WorkerCommand>) => void): void;
  postMessage(message: WorkerEvent, transfer?: Transferable[]): void;
};
const SNAPSHOT_INTERVAL_MS = 50;
let runtime: SimulationRuntime | null = null;
let loopTimer: ReturnType<typeof setTimeout> | null = null;
let lastTickAt = 0;
let frameInFlight = false;

function sendFrame(frame: DotFrame): void {
  if (frameInFlight) return;
  const positions = frame.positions.slice();
  const infected = frame.infected.slice();
  frameInFlight = true;
  workerScope.postMessage({
    type: 'frame',
    frame: { ...frame, positions, infected },
  }, [positions.buffer, infected.buffer]);
}

function runSimulationStep(): void {
  if (!runtime) return;
  const now = performance.now();
  const dt = Math.min(Math.max((now - lastTickAt) / 1000, 0), MAX_SIMULATION_STEP);
  lastTickAt = now;
  runtime.tick(dt);
  loopTimer = setTimeout(runSimulationStep, SNAPSHOT_INTERVAL_MS);
}

workerScope.addEventListener('message', (event) => {
  const command = event.data;
  switch (command.type) {
    case 'initialize':
      runtime ??= new SimulationRuntime(command.count, sendFrame, command.initialInfectedCount);
      workerScope.postMessage({ type: 'initialized' });
      break;
    case 'start':
      if (runtime && loopTimer === null) {
        lastTickAt = performance.now();
        loopTimer = setTimeout(runSimulationStep, SNAPSHOT_INTERVAL_MS);
      }
      break;
    case 'stop':
      if (loopTimer !== null) clearTimeout(loopTimer);
      loopTimer = null;
      break;
    case 'set-agent-speed':
      runtime?.setAgentSpeed(command.speed);
      break;
    case 'set-infection-radius':
      runtime?.setInfectionRadius(command.radius);
      break;
    case 'set-infection-rate':
      runtime?.setInfectionRate(command.rate);
      break;
    case 'set-initial-infected-count':
      runtime?.setInitialInfectedCount(command.count);
      break;
    case 'set-center':
      runtime?.setCenter(command.x, command.z);
      break;
    case 'reset':
      runtime?.reset(command.x, command.z);
      break;
    case 'set-zoom-range':
      runtime?.setTileZoomRange(command.range);
      break;
    case 'set-zoom':
      runtime?.setTileZoom(command.zoom);
      break;
    case 'set-active-tiles':
      runtime?.setActiveTileKeys(command.keys);
      break;
    case 'add-tile':
      runtime?.addTile(command.tile);
      break;
    case 'add-infected':
      runtime?.addRandomInfectedDots(command.count);
      break;
    case 'frame-consumed':
      frameInFlight = false;
      break;
  }
});
