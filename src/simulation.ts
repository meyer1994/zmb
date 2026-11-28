import type { WebGPURenderer } from 'three/webgpu';
import { TypedEmitter } from 'tiny-typed-emitter';

import type { GeometryMask } from './geometry-mask.ts';
import type { AgentModel } from './simulation.gpu.ts';
import { GpuSimulation } from './simulation.gpu.ts';
import { DEFAULT_SIMULATION_SETTINGS, SIMULATION_SETTING_RANGES } from './simulation.settings.ts';
import type { DotFrame, SimulationCounts } from './simulation.types.ts';
import type { MaskData, WorkerCommand } from './simulation.worker.ts';

export type { AgentModel } from './simulation.gpu.ts';
export { SIMULATION_DOMAIN_RADIUS, SIMULATION_GRID_RESOLUTION } from './simulation.settings.ts';
export type { DotFrame, SimulationCounts } from './simulation.types.ts';

const clampValue = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

export interface SimulationEvents {
  /** GPU compute backend: storage buffers to render directly. */
  model: (model: AgentModel) => void;
  /** CPU worker backend: per-tick scene-local positions and infection states. */
  dots: (frame: DotFrame) => void;
  counts: (counts: SimulationCounts) => void;
}

type WorkerEvent =
  | { type: 'initialized' }
  | { type: 'frame'; frame: DotFrame & { infectedCount: number } }
  | { type: 'error'; message: string };

/**
 * Agent simulation facade. Uses the WebGPU compute backend when the renderer
 * runs on WebGPU and falls back to a CPU simulation in a worker on WebGL.
 */
export class Simulation extends TypedEmitter<SimulationEvents> {
  private backend: 'gpu' | 'cpu' | null = null;
  private gpu: GpuSimulation | null = null;
  private worker: Worker | null = null;
  private workerInitialization: { resolve: () => void; reject: (error: Error) => void } | null = null;
  private mask: MaskData | null = null;
  private agentCount: number;
  private agentSpeed: number = DEFAULT_SIMULATION_SETTINGS.agentSpeed;
  private infectionRadius: number = DEFAULT_SIMULATION_SETTINGS.infectionRadius;
  private infectionRate: number = DEFAULT_SIMULATION_SETTINGS.infectionRate;
  private initialInfectedCount: number = DEFAULT_SIMULATION_SETTINGS.initialInfectedCount;
  private lastCounts: SimulationCounts = { agents: -1, infected: -1 };
  private agentModel: AgentModel | null = null;
  private running = false;
  private initialization: Promise<void> | null = null;

  constructor(count: number = DEFAULT_SIMULATION_SETTINGS.agentCount) {
    super();
    this.agentCount = normalizeAgentCount(count);
  }

  get count(): number { return this.agentCount; }

  /** GPU agent buffers; `null` while the CPU backend is active. */
  get model(): AgentModel | null { return this.backend === 'gpu' ? this.agentModel : null; }

  /** Selects the backend once the renderer knows whether WebGPU is available. */
  async initialize(renderer: WebGPURenderer): Promise<void> {
    if (this.initialization) return this.initialization;
    const backend = renderer.backend as typeof renderer.backend & { isWebGPUBackend?: boolean };
    this.initialization = backend.isWebGPUBackend ? Promise.resolve(this.initializeGpu(renderer)) : this.initializeCpu();
    return this.initialization;
  }

  setAgentCount(count: number): void {
    const nextCount = normalizeAgentCount(count);
    if (nextCount === this.agentCount) return;
    this.agentCount = nextCount;
    if (this.gpu) this.gpu.setAgentCount(nextCount);
    else if (this.backend === 'cpu') void this.initializeCpu().catch(logBackendError);
  }

  setGeometryMask(mask: GeometryMask): void {
    this.mask = mask;
    if (this.gpu) this.gpu.setGeometryMask(mask);
    else this.send({ type: 'set-mask', mask });
  }

  setAgentSpeed(speed: number): void {
    this.agentSpeed = clampValue(speed, SIMULATION_SETTING_RANGES.agentSpeed.min, SIMULATION_SETTING_RANGES.agentSpeed.max);
    if (this.gpu) this.gpu.setAgentSpeed(this.agentSpeed);
    else this.send({ type: 'set-agent-speed', speed: this.agentSpeed });
  }

  setInfectionRadius(radius: number): void {
    this.infectionRadius = clampValue(radius, SIMULATION_SETTING_RANGES.infectionRadius.min, SIMULATION_SETTING_RANGES.infectionRadius.max);
    if (this.gpu) this.gpu.setInfectionRadius(this.infectionRadius);
    else this.send({ type: 'set-infection-radius', radius: this.infectionRadius });
  }

  setInfectionRate(rate: number): void {
    this.infectionRate = clampValue(rate, SIMULATION_SETTING_RANGES.infectionRate.min, SIMULATION_SETTING_RANGES.infectionRate.max);
    if (this.gpu) this.gpu.setInfectionRate(this.infectionRate);
    else this.send({ type: 'set-infection-rate', rate: this.infectionRate });
  }

  setInitialInfectedCount(count: number): void {
    this.initialInfectedCount = clampValue(
      Math.round(count),
      SIMULATION_SETTING_RANGES.initialInfectedCount.min,
      SIMULATION_SETTING_RANGES.initialInfectedCount.max,
    );
    if (this.gpu) this.gpu.setInitialInfectedCount(this.initialInfectedCount);
    else this.send({ type: 'set-initial-infected-count', count: this.initialInfectedCount });
  }

  addRandomInfectedDots(count: number): void {
    const additions = Math.max(0, Math.floor(count));
    if (this.gpu) this.gpu.addRandomInfectedDots(additions);
    else this.send({ type: 'add-infected', count: additions });
  }

  /** Respawns every agent around the scene-local center of the current domain. */
  reset(centerX: number, centerZ: number): void {
    if (this.gpu) this.gpu.reset(centerX, centerZ);
    else this.send({ type: 'reset', centerX, centerZ });
    this.lastCounts = { agents: -1, infected: -1 };
    this.reportCounts(Math.min(this.agentCount, this.initialInfectedCount));
  }

  start(): void {
    this.running = true;
    if (this.gpu) this.gpu.start();
    else this.send({ type: 'start' });
    // Counts may have been reported before a listener was attached.
    this.lastCounts = { agents: -1, infected: -1 };
    this.reportCounts(this.gpu?.infectedCount ?? Math.min(this.agentCount, this.initialInfectedCount));
  }

  stop(): void {
    this.running = false;
    if (this.gpu) this.gpu.stop();
    else this.send({ type: 'stop' });
  }

  /** Advances the GPU backend; the CPU backend ticks itself inside its worker. */
  compute(dt: number): void {
    if (!this.running || !this.gpu) return;
    this.gpu.compute(dt);
  }

  dispose(): void {
    this.worker?.terminate();
    this.worker = null;
    this.gpu?.dispose();
    this.gpu = null;
    this.removeAllListeners();
  }

  private initializeGpu(renderer: WebGPURenderer): void {
    this.worker?.terminate();
    this.worker = null;
    this.backend = 'gpu';
    const gpu = new GpuSimulation(renderer, this.agentCount);
    gpu.setAgentSpeed(this.agentSpeed);
    gpu.setInfectionRadius(this.infectionRadius);
    gpu.setInfectionRate(this.infectionRate);
    gpu.setInitialInfectedCount(this.initialInfectedCount);
    if (this.mask) gpu.setGeometryMask(this.mask);
    gpu.on('model', (model) => {
      this.agentModel = model;
      this.emit('model', model);
    });
    gpu.on('counts', (counts) => this.reportCounts(counts.infected));
    this.gpu = gpu;
    this.agentModel = gpu.model;
    if (this.running) gpu.start();
  }

  /** Spawns a fresh CPU worker with the current settings, count, and mask. */
  private initializeCpu(): Promise<void> {
    this.gpu?.dispose();
    this.gpu = null;
    this.worker?.terminate();
    this.backend = 'cpu';
    const worker = new Worker(new URL('./simulation.worker.ts', import.meta.url), { type: 'module' });
    this.worker = worker;
    worker.addEventListener('message', (event: MessageEvent<WorkerEvent>) => this.handleWorkerMessage(event, worker));
    worker.addEventListener('error', (event: ErrorEvent) => this.handleWorkerError(event, worker));

    const initialized = new Promise<void>((resolve, reject) => {
      this.workerInitialization = { resolve, reject };
      worker.postMessage({ type: 'initialize', count: this.agentCount, initialInfectedCount: this.initialInfectedCount });
    });

    return initialized.then(() => {
      if (worker !== this.worker) return;
      this.send({ type: 'set-agent-speed', speed: this.agentSpeed });
      this.send({ type: 'set-infection-radius', radius: this.infectionRadius });
      this.send({ type: 'set-infection-rate', rate: this.infectionRate });
      if (this.mask) this.send({ type: 'set-mask', mask: this.mask });
      if (this.running) this.send({ type: 'start' });
    });
  }

  private send(command: WorkerCommand): void {
    this.worker?.postMessage(command);
  }

  private handleWorkerMessage(event: MessageEvent<WorkerEvent>, worker: Worker): void {
    if (worker !== this.worker) return;
    if (event.data.type === 'initialized') {
      this.workerInitialization?.resolve();
      this.workerInitialization = null;
    } else if (event.data.type === 'frame') {
      const frame = event.data.frame;
      this.reportCounts(frame.infectedCount);
      try {
        this.emit('dots', frame);
      } finally {
        this.send({ type: 'frame-consumed' });
      }
    } else {
      this.workerInitialization?.reject(new Error(event.data.message));
      this.workerInitialization = null;
    }
  }

  private handleWorkerError(event: ErrorEvent, worker: Worker): void {
    if (worker !== this.worker) return;
    this.workerInitialization?.reject(new Error(event.message || 'Simulation worker failed'));
    this.workerInitialization = null;
  }

  private reportCounts(infected: number): void {
    const counts = { agents: this.agentCount, infected };
    if (counts.agents === this.lastCounts.agents && counts.infected === this.lastCounts.infected) return;
    this.lastCounts = counts;
    this.emit('counts', counts);
  }
}

function normalizeAgentCount(count: number): number {
  const value = Number.isFinite(count) ? count : DEFAULT_SIMULATION_SETTINGS.agentCount;
  const { min, max, step } = SIMULATION_SETTING_RANGES.agentCount;
  const bounded = clampValue(Math.round(value), min, max);
  return clampValue(Math.round(bounded / step) * step, min, max);
}

function logBackendError(error: unknown): void {
  console.error('Could not restart the simulation backend', error);
}
