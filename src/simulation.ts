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

/** Main-thread facade; the worker owns simulation state and advances it independently. */
export class Simulation extends TypedEmitter<SimulationEvents> {
  readonly count: number;
  private readonly worker: Worker;
  private readonly initializationPromise: Promise<void>;
  private resolveInitialization: (() => void) | null = null;
  private rejectInitialization: ((error: Error) => void) | null = null;
  private startedAt: number | null = null;
  private completedSteps = 0;
  private elapsedSimulationSeconds = 0;
  private speedScale: SimulationSpeed = 1;
  private tileZoomRange: TileZoomRange = { minZoom: 13, maxZoom: 14 };
  private tileZoomLevel = 14;

  constructor(count = DEFAULT_DOT_COUNT) {
    super();
    this.count = count;
    this.worker = new Worker(new URL('./simulation.worker.ts', import.meta.url), { type: 'module' });
    this.worker.addEventListener('message', this.handleWorkerMessage);
    this.worker.addEventListener('error', this.handleWorkerError);
    this.initializationPromise = new Promise<void>((resolve, reject) => {
      this.resolveInitialization = resolve;
      this.rejectInitialization = reject;
    });
    this.send({ type: 'initialize', count });
  }

  initialize(): Promise<void> {
    return this.initializationPromise;
  }

  get startTime(): number | null { return this.startedAt; }
  get stepCount(): number { return this.completedSteps; }
  get speed(): SimulationSpeed { return this.speedScale; }
  get elapsedSeconds(): number { return this.elapsedSimulationSeconds; }

  setSpeed(speed: SimulationSpeed): void {
    this.speedScale = speed;
    this.send({ type: 'set-speed', speed });
  }

  addRandomInfectedDots(count = 10): void {
    this.send({ type: 'add-infected', count });
  }

  setTileZoomRange(range: TileZoomRange): void {
    this.tileZoomRange = range;
    this.tileZoomLevel = clamp(this.tileZoomLevel, range.minZoom, range.maxZoom);
    this.send({ type: 'set-zoom-range', range });
  }

  setTileZoom(zoom: number): void {
    this.tileZoomLevel = clamp(Math.floor(zoom), this.tileZoomRange.minZoom, this.tileZoomRange.maxZoom);
    this.send({ type: 'set-zoom', zoom: this.tileZoomLevel });
  }

  start(): void {
    if (this.startedAt !== null) return;
    this.startedAt = performance.now();
    this.send({ type: 'start' });
  }

  stop(): void {
    this.send({ type: 'stop' });
    this.startedAt = null;
  }

  setCenter(x: number, z: number): void {
    this.send({ type: 'set-center', x, z });
  }

  setActiveTileKeys(keys: Iterable<string>): void {
    this.send({ type: 'set-active-tiles', keys: [...keys] });
  }

  addTile(tile: LoadedTile): void {
    const mask = {
      resolution: tile.data.walkability.resolution,
      blocked: tile.data.walkability.blocked.slice(),
    };
    this.worker.postMessage({
      type: 'add-tile',
      tile: { key: tile.key, x: tile.x, y: tile.y, z: tile.z, mask },
    } satisfies WorkerCommand, [mask.blocked.buffer]);
  }

  private send(command: WorkerCommand): void {
    this.worker.postMessage(command);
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
