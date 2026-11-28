import type { Scene } from 'three';
import type { WebGPURenderer } from 'three/webgpu';
import { TypedEmitter } from 'tiny-typed-emitter';

import type { SimulationSpeed } from './simulation.worker.ts';
import type { LoadedTile } from './tiles.types.ts';
import type { TileZoomRange } from './utils.ts';

const DEFAULT_DOT_COUNT = 50_000;
const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

export type { SimulationSpeed } from './simulation.worker.ts';
export interface DotFrame { positions: Float32Array; infected: Uint8Array; count: number }
export interface SimulationEvents { 'update:dots': (frame: DotFrame) => void }

type WorkerCommand =
  | { type: 'initialize'; count: number }
  | { type: 'start' }
  | { type: 'stop' }
  | { type: 'set-speed'; speed: SimulationSpeed }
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
  readonly count: number;
  private worker: Worker | null = null;
  private gpuSimulation: import('./gpu-simulation.ts').GpuSimulation | null = null;
  private initializationPromise: Promise<void> | null = null;
  private resolveInitialization: (() => void) | null = null;
  private rejectInitialization: ((error: Error) => void) | null = null;
  private startedAt: number | null = null;
  private completedSteps = 0;
  private elapsedSimulationSeconds = 0;
  private speedScale: SimulationSpeed = 1;
  private tileZoomRange: TileZoomRange = { minZoom: 13, maxZoom: 14 };
  private tileZoomLevel = 14;
  private centerX = 0;
  private centerZ = 0;
  private activeTileKeys: string[] = [];
  private readonly pendingTiles: LoadedTile[] = [];
  private pendingInfections = 0;

  constructor(count = DEFAULT_DOT_COUNT) {
    super();
    this.count = count;
  }

  async initialize(renderer: WebGPURenderer, scene: Scene): Promise<void> {
    if (this.initializationPromise) return this.initializationPromise;
    this.initializationPromise = this.initializeBackend(renderer, scene);
    return this.initializationPromise;
  }

  get startTime(): number | null { return this.startedAt; }
  get stepCount(): number { return this.completedSteps; }
  get speed(): SimulationSpeed { return this.speedScale; }
  get elapsedSeconds(): number { return this.elapsedSimulationSeconds; }

  setSpeed(speed: SimulationSpeed): void {
    this.speedScale = speed;
    this.gpuSimulation?.setSpeed(speed);
    this.send({ type: 'set-speed', speed });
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
    this.gpuSimulation?.setCenter(x, z);
    this.send({ type: 'set-center', x, z });
  }

  reset(x: number, z: number, localX: number, localZ: number): void {
    this.centerX = x;
    this.centerZ = z;
    this.completedSteps = 0;
    this.elapsedSimulationSeconds = 0;
    if (this.startedAt !== null) this.startedAt = performance.now();
    this.gpuSimulation?.reset(x, z, localX, localZ);
    this.send({ type: 'reset', x, z });
  }

  setActiveTileKeys(keys: Iterable<string>): void {
    this.activeTileKeys = [...keys];
    this.gpuSimulation?.setActiveTileKeys(this.activeTileKeys);
    this.send({ type: 'set-active-tiles', keys: this.activeTileKeys });
  }

  addTile(tile: LoadedTile): void {
    this.gpuSimulation?.addTile(tile);
    if (this.worker) this.postTile(tile);
    else this.pendingTiles.push(tile);
  }

  private async initializeBackend(renderer: WebGPURenderer, scene: Scene): Promise<void> {
    const backend = renderer.backend as typeof renderer.backend & { isWebGPUBackend?: boolean };
    if (backend.isWebGPUBackend) {
      const { GpuSimulation } = await import('./gpu-simulation.ts');
      this.gpuSimulation = new GpuSimulation(renderer, scene, this.count);
      this.gpuSimulation.setSpeed(this.speedScale);
      this.gpuSimulation.setTileZoomRange(this.tileZoomRange);
      this.gpuSimulation.setTileZoom(this.tileZoomLevel);
      this.gpuSimulation.setCenter(this.centerX, this.centerZ);
      this.gpuSimulation.setActiveTileKeys(this.activeTileKeys);
      for (const tile of this.pendingTiles) this.gpuSimulation.addTile(tile);
      this.pendingTiles.length = 0;
      if (this.pendingInfections) this.gpuSimulation.addRandomInfectedDots(this.pendingInfections);
      return;
    }

    this.worker = new Worker(new URL('./simulation.worker.ts', import.meta.url), { type: 'module' });
    this.worker.addEventListener('message', this.handleWorkerMessage);
    this.worker.addEventListener('error', this.handleWorkerError);
    await new Promise<void>((resolve, reject) => {
      this.resolveInitialization = resolve;
      this.rejectInitialization = reject;
      this.send({ type: 'initialize', count: this.count });
    });
    this.send({ type: 'set-speed', speed: this.speedScale });
    this.send({ type: 'set-zoom-range', range: this.tileZoomRange });
    this.send({ type: 'set-zoom', zoom: this.tileZoomLevel });
    this.send({ type: 'set-center', x: this.centerX, z: this.centerZ });
    this.send({ type: 'set-active-tiles', keys: this.activeTileKeys });
    for (const tile of this.pendingTiles) this.postTile(tile);
    this.pendingTiles.length = 0;
    if (this.pendingInfections) this.send({ type: 'add-infected', count: this.pendingInfections });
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

  private readonly handleWorkerMessage = (event: MessageEvent<WorkerEvent>): void => {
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

  private readonly handleWorkerError = (event: ErrorEvent): void => {
    this.rejectInitialization?.(new Error(event.message || 'Simulation worker failed'));
    this.resolveInitialization = null;
    this.rejectInitialization = null;
  };
}
