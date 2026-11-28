import type { Scene } from 'three';
import type { WebGPURenderer } from 'three/webgpu';
import { TypedEmitter } from 'tiny-typed-emitter';

import { DEFAULT_SIMULATION_SETTINGS, SIMULATION_SETTING_RANGES } from './simulation.settings.ts';
import type { LoadedTile } from './tiles.types.ts';
import type { TileZoomRange } from './utils.ts';
const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

export interface DotFrame { positions: Float32Array; infected: Uint8Array; count: number }
export interface SimulationEvents { 'update:dots': (frame: DotFrame) => void }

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
  | { type: 'add-tile'; tile: { key: string; x: number; y: number; z: number; mask: { resolution: number; blocked: Uint8Array } } }
  | { type: 'add-infected'; count: number }
  | { type: 'frame-consumed' };

type WorkerEvent =
  | { type: 'initialized' }
  | { type: 'frame'; frame: DotFrame & { stepCount: number; elapsedSeconds: number } }
  | { type: 'error'; message: string };

/** Uses GPU compute when WebGPU is active; otherwise runs the CPU simulation in a worker. */
export class Simulation extends TypedEmitter<SimulationEvents> {
  private agentCount: number;
  private currentAgentSpeed: number = DEFAULT_SIMULATION_SETTINGS.agentSpeed;
  private infectionRadius: number = DEFAULT_SIMULATION_SETTINGS.infectionRadius;
  private infectionRate: number = DEFAULT_SIMULATION_SETTINGS.infectionRate;
  private initialInfectedCount: number = DEFAULT_SIMULATION_SETTINGS.initialInfectedCount;
  private worker: Worker | null = null;
  private renderer: WebGPURenderer | null = null;
  private scene: Scene | null = null;
  private backendReady = false;
  private backendAgentCount: number = DEFAULT_SIMULATION_SETTINGS.agentCount;
  private backendRebuild = Promise.resolve();
  private gpuSimulation: import('./gpu-simulation.ts').GpuSimulation | null = null;
  private initializationPromise: Promise<void> | null = null;
  private resolveInitialization: (() => void) | null = null;
  private rejectInitialization: ((error: Error) => void) | null = null;
  private startedAt: number | null = null;
  private completedSteps = 0;
  private elapsedSimulationSeconds = 0;
  private tileZoomRange: TileZoomRange = { minZoom: 13, maxZoom: 14 };
  private tileZoomLevel = 14;
  private centerX = 0;
  private centerZ = 0;
  private localCenterX = 0;
  private localCenterZ = 0;
  private activeTileKeys: string[] = [];
  private readonly tiles = new Map<string, LoadedTile>();
  private pendingInfections = 0;

  constructor(count = DEFAULT_SIMULATION_SETTINGS.agentCount) {
    super();
    this.agentCount = this.normalizeAgentCount(count);
  }

  async initialize(renderer: WebGPURenderer, scene: Scene): Promise<void> {
    if (this.initializationPromise) return this.initializationPromise;
    this.renderer = renderer;
    this.scene = scene;
    this.initializationPromise = this.initializeBackend(renderer, scene).then(async () => {
      this.backendReady = true;
      if (this.backendAgentCount !== this.agentCount) await this.rebuildBackend();
    });
    return this.initializationPromise;
  }

  get count(): number { return this.agentCount; }
  get startTime(): number | null { return this.startedAt; }
  get stepCount(): number { return this.completedSteps; }
  get elapsedSeconds(): number { return this.elapsedSimulationSeconds; }

  setAgentSpeed(speed: number): void {
    this.currentAgentSpeed = clamp(speed, SIMULATION_SETTING_RANGES.agentSpeed.min, SIMULATION_SETTING_RANGES.agentSpeed.max);
    this.gpuSimulation?.setAgentSpeed(this.currentAgentSpeed);
    this.send({ type: 'set-agent-speed', speed: this.currentAgentSpeed });
  }

  setInfectionRadius(radius: number): void {
    this.infectionRadius = clamp(radius, SIMULATION_SETTING_RANGES.infectionRadius.min, SIMULATION_SETTING_RANGES.infectionRadius.max);
    this.gpuSimulation?.setInfectionRadius(this.infectionRadius);
    this.send({ type: 'set-infection-radius', radius: this.infectionRadius });
  }

  setInfectionRate(rate: number): void {
    this.infectionRate = clamp(rate, SIMULATION_SETTING_RANGES.infectionRate.min, SIMULATION_SETTING_RANGES.infectionRate.max);
    this.gpuSimulation?.setInfectionRate(this.infectionRate);
    this.send({ type: 'set-infection-rate', rate: this.infectionRate });
  }

  setInitialInfectedCount(count: number): void {
    this.initialInfectedCount = clamp(
      Math.round(count),
      SIMULATION_SETTING_RANGES.initialInfectedCount.min,
      SIMULATION_SETTING_RANGES.initialInfectedCount.max,
    );
    this.gpuSimulation?.setInitialInfectedCount(this.initialInfectedCount);
    this.send({ type: 'set-initial-infected-count', count: this.initialInfectedCount });
  }

  setAgentCount(count: number): void {
    const nextCount = this.normalizeAgentCount(count);
    if (nextCount === this.agentCount) return;
    this.agentCount = nextCount;
    this.completedSteps = 0;
    this.elapsedSimulationSeconds = 0;
    if (this.backendReady) {
      this.backendRebuild = this.backendRebuild.then(() => this.rebuildBackend()).catch((error: unknown) => {
        console.error('Could not apply agent count', error);
      });
    }
  }

  addRandomInfectedDots(count = 10): void {
    if (this.gpuSimulation) this.gpuSimulation.addRandomInfectedDots(count);
    else if (this.worker) this.send({ type: 'add-infected', count });
    else this.pendingInfections += count;
  }

  setTileZoomRange(range: TileZoomRange): void {
    this.tileZoomRange = range;
    this.tileZoomLevel = clamp(this.tileZoomLevel, range.minZoom, range.maxZoom);
    this.gpuSimulation?.setTileZoomRange(range);
    this.send({ type: 'set-zoom-range', range });
  }

  setTileZoom(zoom: number): void {
    this.tileZoomLevel = clamp(Math.floor(zoom), this.tileZoomRange.minZoom, this.tileZoomRange.maxZoom);
    this.gpuSimulation?.setTileZoom(this.tileZoomLevel);
    this.send({ type: 'set-zoom', zoom: this.tileZoomLevel });
  }

  setDotBrightness(factor: number): void {
    this.gpuSimulation?.setDotBrightness(factor);
  }

  start(): void {
    if (this.startedAt !== null) return;
    this.startedAt = performance.now();
    this.gpuSimulation?.start();
    this.send({ type: 'start' });
  }

  stop(): void {
    this.startedAt = null;
    this.gpuSimulation?.stop();
    this.send({ type: 'stop' });
  }

  compute(dt: number): void {
    if (!this.gpuSimulation || this.startedAt === null) return;
    this.gpuSimulation.compute(dt);
  }

  setCenter(x: number, z: number): void {
    this.centerX = x;
    this.centerZ = z;
    this.localCenterX = 0;
    this.localCenterZ = 0;
    this.gpuSimulation?.setCenter(x, z);
    this.send({ type: 'set-center', x, z });
  }

  reset(x: number, z: number, localX: number, localZ: number): void {
    this.centerX = x;
    this.centerZ = z;
    this.localCenterX = localX;
    this.localCenterZ = localZ;
    this.completedSteps = 0;
    this.elapsedSimulationSeconds = 0;
    if (this.startedAt !== null) this.startedAt = performance.now();
    this.gpuSimulation?.reset(x, z, localX, localZ);
    this.send({ type: 'reset', x, z });
  }

  setActiveTileKeys(keys: Iterable<string>): void {
    this.activeTileKeys = [...keys];
    const active = new Set(this.activeTileKeys);
    for (const key of this.tiles.keys()) {
      if (!active.has(key)) this.tiles.delete(key);
    }
    this.gpuSimulation?.setActiveTileKeys(this.activeTileKeys);
    this.send({ type: 'set-active-tiles', keys: this.activeTileKeys });
  }

  addTile(tile: LoadedTile): void {
    this.tiles.set(tile.key, tile);
    this.gpuSimulation?.addTile(tile);
    if (this.worker) this.postTile(tile);
  }

  private async initializeBackend(renderer: WebGPURenderer, scene: Scene): Promise<void> {
    const agentCount = this.agentCount;
    const backend = renderer.backend as typeof renderer.backend & { isWebGPUBackend?: boolean };
    if (backend.isWebGPUBackend) {
      const { GpuSimulation } = await import('./gpu-simulation.ts');
      this.backendAgentCount = agentCount;
      this.gpuSimulation = new GpuSimulation(renderer, scene, agentCount, this.initialInfectedCount);
      this.gpuSimulation.setAgentSpeed(this.currentAgentSpeed);
      this.gpuSimulation.setInfectionRadius(this.infectionRadius);
      this.gpuSimulation.setInfectionRate(this.infectionRate);
      this.gpuSimulation.setInitialInfectedCount(this.initialInfectedCount);
      this.gpuSimulation.setTileZoomRange(this.tileZoomRange);
      this.gpuSimulation.setTileZoom(this.tileZoomLevel);
      this.gpuSimulation.setCenter(this.centerX, this.centerZ);
      if (this.localCenterX !== 0 || this.localCenterZ !== 0) {
        this.gpuSimulation.reset(this.centerX, this.centerZ, this.localCenterX, this.localCenterZ);
      }
      this.gpuSimulation.setActiveTileKeys(this.activeTileKeys);
      for (const tile of this.tiles.values()) this.gpuSimulation.addTile(tile);
      if (this.pendingInfections) {
        this.gpuSimulation.addRandomInfectedDots(this.pendingInfections);
        this.pendingInfections = 0;
      }
      return;
    }

    const worker = new Worker(new URL('./simulation.worker.ts', import.meta.url), { type: 'module' });
    this.worker = worker;
    worker.addEventListener('message', (event: MessageEvent<WorkerEvent>) => this.handleWorkerMessage(event, worker));
    worker.addEventListener('error', (event: ErrorEvent) => this.handleWorkerError(event, worker));
    this.backendAgentCount = agentCount;
    await new Promise<void>((resolve, reject) => {
      this.resolveInitialization = resolve;
      this.rejectInitialization = reject;
      this.send({ type: 'initialize', count: agentCount, initialInfectedCount: this.initialInfectedCount });
    });
    this.send({ type: 'set-agent-speed', speed: this.currentAgentSpeed });
    this.send({ type: 'set-infection-radius', radius: this.infectionRadius });
    this.send({ type: 'set-infection-rate', rate: this.infectionRate });
    this.send({ type: 'set-initial-infected-count', count: this.initialInfectedCount });
    this.send({ type: 'set-zoom-range', range: this.tileZoomRange });
    this.send({ type: 'set-zoom', zoom: this.tileZoomLevel });
    this.send({ type: 'set-center', x: this.centerX, z: this.centerZ });
    this.send({ type: 'set-active-tiles', keys: this.activeTileKeys });
    for (const tile of this.tiles.values()) this.postTile(tile);
    if (this.pendingInfections) {
      this.send({ type: 'add-infected', count: this.pendingInfections });
      this.pendingInfections = 0;
    }
  }

  private async rebuildBackend(): Promise<void> {
    if (!this.renderer || !this.scene || !this.backendReady) return;
    const wasRunning = this.startedAt !== null;
    this.worker?.terminate();
    this.worker = null;
    this.gpuSimulation?.dispose();
    this.gpuSimulation = null;
    this.resolveInitialization = null;
    this.rejectInitialization = null;
    this.completedSteps = 0;
    this.elapsedSimulationSeconds = 0;
    await this.initializeBackend(this.renderer, this.scene);
    if (wasRunning) {
      this.gpuSimulation?.start();
      this.send({ type: 'start' });
    }
  }

  private normalizeAgentCount(count: number): number {
    const value = Number.isFinite(count) ? count : DEFAULT_SIMULATION_SETTINGS.agentCount;
    const { min, max, step } = SIMULATION_SETTING_RANGES.agentCount;
    const bounded = clamp(Math.round(value), min, max);
    return clamp(Math.round(bounded / step) * step, min, max);
  }

  private send(command: WorkerCommand): void {
    this.worker?.postMessage(command);
  }

  private postTile(tile: LoadedTile): void {
    if (!this.worker) return;
    const mask = {
      resolution: tile.data.walkability.resolution,
      blocked: tile.data.walkability.blocked.slice(),
    };
    this.worker.postMessage({
      type: 'add-tile',
      tile: { key: tile.key, x: tile.x, y: tile.y, z: tile.z, mask },
    } satisfies WorkerCommand, [mask.blocked.buffer]);
  }

  private readonly handleWorkerMessage = (event: MessageEvent<WorkerEvent>, worker: Worker): void => {
    if (worker !== this.worker) return;
    if (event.data.type === 'initialized') {
      this.resolveInitialization?.();
      this.resolveInitialization = null;
      this.rejectInitialization = null;
    } else if (event.data.type === 'frame') {
      this.completedSteps = event.data.frame.stepCount;
      this.elapsedSimulationSeconds = event.data.frame.elapsedSeconds;
      try {
        this.emit('update:dots', event.data.frame);
      } finally {
        this.send({ type: 'frame-consumed' });
      }
    } else {
      this.rejectInitialization?.(new Error(event.data.message));
      this.resolveInitialization = null;
      this.rejectInitialization = null;
    }
  };

  private readonly handleWorkerError = (event: ErrorEvent, worker: Worker): void => {
    if (worker !== this.worker) return;
    this.rejectInitialization?.(new Error(event.message || 'Simulation worker failed'));
    this.resolveInitialization = null;
    this.rejectInitialization = null;
  };
}
