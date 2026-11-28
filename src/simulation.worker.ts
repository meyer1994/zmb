/// <reference lib="webworker" />

import { DEFAULT_SIMULATION_SETTINGS, SIMULATION_SETTING_RANGES } from './simulation.settings.ts';

const DOT_SPEED_MIN = 0.6;
const DOT_SPEED_MAX = 1.5;
const INFECTION_GRID_CELL_SIZE = DEFAULT_SIMULATION_SETTINGS.infectionRadius;
const INFECTION_CHECK_INTERVAL = 0.25;
const MAX_SIMULATION_STEP = 0.05;
const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

export interface MaskData {
  /** Scene-local center of the square domain covered by the mask. */
  centerX: number;
  centerZ: number;
  /** World units covered by each side of the domain. */
  span: number;
  /** Cells per side. */
  resolution: number;
  /** 1 = blocked, 0 = walkable; indexed as `z * resolution + x`. */
  blocked: Uint8Array;
}

interface DotFrame { positions: Float32Array; infected: Uint8Array; count: number; infectedCount: number }
interface Point { x: number; z: number }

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
  private mask: MaskData | null = null;
  private maskCellSize = 1;
  private maskOriginX = 0;
  private maskOriginZ = 0;
  private radius = 220;
  private startedAt: number | null = null;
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
    this.initialInfectedCount = initialInfectedCount;
    this.positions = new Float32Array(count * 2);
    this.headings = new Float32Array(count);
    this.speeds = new Float32Array(count);
    this.turnTimers = new Float32Array(count);
    this.infected = new Uint8Array(count);
    this.pendingInfections = new Uint8Array(count);
    this.seedInitialInfections();
    this.resetPositions();
  }

  setAgentSpeed(speed: number): void {
    this.agentSpeed = clamp(speed, SIMULATION_SETTING_RANGES.agentSpeed.min, SIMULATION_SETTING_RANGES.agentSpeed.max);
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

  /** Adopts a mask for the current view domain without moving settled dots. */
  setMask(mask: MaskData): void {
    const isFirstMask = this.mask === null;
    this.mask = mask;
    this.maskCellSize = mask.span / mask.resolution;
    this.maskOriginX = mask.centerX - mask.span / 2;
    this.maskOriginZ = mask.centerZ - mask.span / 2;
    this.radius = mask.span / 2;
    this.centerX = mask.centerX;
    this.centerZ = mask.centerZ;
    // Dots spawned before the first mask could not know where buildings are.
    if (isFirstMask) this.resetPositions();
    else this.relocateInvalidDots();
    this.emitDots();
  }

  addRandomInfectedDots(count = 10): void {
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
  }

  start(): void {
    if (this.startedAt === null) this.startedAt = performance.now();
  }

  reset(centerX: number, centerZ: number): void {
    this.centerX = centerX;
    this.centerZ = centerZ;
    this.resetPositions();
    this.infected.fill(0);
    this.pendingInfections.fill(0);
    this.infectionBuckets.clear();
    this.seedInitialInfections();
    this.infectionCheckTime = 0;
    if (this.startedAt !== null) this.startedAt = performance.now();
    this.emitDots();
  }

  tick(dt: number): void {
    this.start();
    const elapsed = Math.min(Math.max(dt, 0), MAX_SIMULATION_STEP);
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

  /**
   * Cleans up after a mask change: dots left outside the domain are moved back in
   * (they are off-screen) and dots left inside a building are nudged to nearby
   * walkable ground. Neither case teleports dots across the view.
   */
  private relocateInvalidDots(): void {
    const maxDistance = this.maskCellSize * 4;
    let moved = false;
    for (let i = 0; i < this.count; i += 1) {
      const p = i * 2;
      const x = this.positions[p];
      const z = this.positions[p + 1];
      if (Math.abs(x - this.centerX) > this.radius || Math.abs(z - this.centerZ) > this.radius) {
        // Pull dots that fell outside the view back to the nearest edge.
        const edge = this.radius * 0.98;
        this.positions[p] = Math.max(this.centerX - edge, Math.min(this.centerX + edge, x));
        this.positions[p + 1] = Math.max(this.centerZ - edge, Math.min(this.centerZ + edge, z));
        moved = true;
        continue;
      }
      if (this.isWalkable(x, z)) continue;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const angle = Math.random() * Math.PI * 2;
        const distance = Math.random() * maxDistance;
        const nextX = x + Math.cos(angle) * distance;
        const nextZ = z + Math.sin(angle) * distance;
        if (!this.isWalkable(nextX, nextZ)) continue;
        this.positions[p] = nextX;
        this.positions[p + 1] = nextZ;
        moved = true;
        break;
      }
    }
    if (moved) this.emitDots();
  }

  private findValidSpawnPosition(): Point {
    for (let attempt = 0; attempt < 128; attempt += 1) {
      const angle = Math.random() * Math.PI * 2;
      const radius = Math.sqrt(Math.random()) * this.radius;
      const candidate = { x: this.centerX + Math.cos(angle) * radius, z: this.centerZ + Math.sin(angle) * radius };
      if (this.isWalkable(candidate.x, candidate.z)) return candidate;
    }

    const spacing = 8;
    for (let radius = 0; radius <= this.radius; radius += spacing) {
      const samples = Math.max(8, Math.ceil((Math.PI * 2 * radius) / spacing));
      for (let sample = 0; sample < samples; sample += 1) {
        const angle = (sample / samples) * Math.PI * 2;
        const x = this.centerX + Math.cos(angle) * radius;
        const z = this.centerZ + Math.sin(angle) * radius;
        if (this.isWalkable(x, z)) return { x, z };
      }
    }

    return { x: this.centerX, z: this.centerZ };
  }

  private isWalkable(x: number, z: number): boolean {
    const mask = this.mask;
    if (!mask) return true;
    const cellX = Math.floor((x - this.maskOriginX) / this.maskCellSize);
    const cellZ = Math.floor((z - this.maskOriginZ) / this.maskCellSize);
    if (cellX < 0 || cellZ < 0 || cellX >= mask.resolution || cellZ >= mask.resolution) return true;
    return mask.blocked[cellZ * mask.resolution + cellX] === 0;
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
      if (dx * dx + dz * dz > this.radius * this.radius) {
        this.headings[i] = Math.atan2(-dz, -dx) + (Math.random() - 0.5) * 0.7;
        nextX = currentX + Math.cos(this.headings[i]) * this.speeds[i] * this.agentSpeed * step;
        nextZ = currentZ + Math.sin(this.headings[i]) * this.speeds[i] * this.agentSpeed * step;
      }

      if (this.isWalkable(nextX, nextZ)) {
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
    const gridWidth = Math.ceil((this.radius * 2) / cellSize) + 2;
    const gridOffset = Math.ceil(this.radius / cellSize) + 1;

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

  /** Dots are emitted as a single batch per tick; per-dot messages were too CPU intensive. */
  private emitDots(): void {
    this.postFrame({
      positions: this.positions,
      infected: this.infected,
      count: this.count,
      infectedCount: this.infectedCount,
    });
  }
}

export type WorkerCommand =
  | { type: 'initialize'; count: number; initialInfectedCount: number }
  | { type: 'start' }
  | { type: 'stop' }
  | { type: 'set-agent-speed'; speed: number }
  | { type: 'set-infection-radius'; radius: number }
  | { type: 'set-infection-rate'; rate: number }
  | { type: 'set-initial-infected-count'; count: number }
  | { type: 'reset'; centerX: number; centerZ: number }
  | { type: 'set-mask'; mask: MaskData }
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
  workerScope.postMessage({ type: 'frame', frame: { ...frame, positions, infected } }, [positions.buffer, infected.buffer]);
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
    case 'reset':
      runtime?.reset(command.centerX, command.centerZ);
      break;
    case 'set-mask':
      runtime?.setMask(command.mask);
      break;
    case 'add-infected':
      runtime?.addRandomInfectedDots(command.count);
      break;
    case 'frame-consumed':
      frameInFlight = false;
      break;
  }
});

export {};
