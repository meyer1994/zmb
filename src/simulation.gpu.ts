import {
  atan,
  atomicLoad,
  atomicMax,
  atomicStore,
  Break,
  ceil,
  clamp,
  cos,
  float,
  floor,
  Fn,
  hash,
  If,
  instancedArray,
  instanceIndex,
  int,
  Loop,
  max,
  min,
  sin,
  uint,
  uniform,
  vec2,
  vec3,
} from 'three/tsl';
import type { ComputeNode, Node, StorageBufferNode, WebGPURenderer } from 'three/webgpu';
import * as THREE from 'three/webgpu';
import { TypedEmitter } from 'tiny-typed-emitter';

import type { GeometryMask } from './geometry-mask.ts';
import {
  DEFAULT_SIMULATION_SETTINGS,
  SIMULATION_DEFAULT_DOMAIN_SPAN,
  SIMULATION_GRID_RESOLUTION,
  SIMULATION_SETTING_RANGES,
} from './simulation.settings.ts';
import type { SimulationCounts } from './simulation.types.ts';

const GRID_SIZE = SIMULATION_GRID_RESOLUTION * SIMULATION_GRID_RESOLUTION;
const MAX_INFECTION_RADIUS = SIMULATION_SETTING_RANGES.infectionRadius.max;
/** Cells an agent may hop when it is stuck inside a blocked cell. */
const LOCAL_ESCAPE_CELLS = 4;
const DEFAULT_DOMAIN_HALF_SPAN = SIMULATION_DEFAULT_DOMAIN_SPAN / 2;
const DOT_SPEED_MIN = 0.6;
const DOT_SPEED_MAX = 1.5;
const MAX_SIMULATION_STEP = 0.05;
const MAX_SUBSTEPS = 16;
const clampValue = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

/** GPU-resident agent population handed to the renderer. */
export interface AgentModel {
  count: number;
  /** Per-instance scene-local position (vec3). */
  position: Node<'vec3'>;
  /** Per-instance infection state: 0 = healthy, 1 = infected (float). */
  infection: Node<'float'>;
}

export interface SimulationEvents {
  model: (model: AgentModel) => void;
  counts: (counts: SimulationCounts) => void;
}

/**
 * GPU compute simulation of random-walking agents. It receives only an agent
 * count and a 2D geometry mask, and exposes the agent storage buffers as an
 * {@link AgentModel} for the renderer to draw. Requires a WebGPU backend.
 */
export class GpuSimulation extends TypedEmitter<SimulationEvents> {
  private positions!: StorageBufferNode<'vec3'>;
  private states!: StorageBufferNode<'vec4'>;
  private infectionGrid!: StorageBufferNode<'uint'>;
  private walkabilityGrid!: StorageBufferNode<'uint'>;
  private clearGridCompute!: ComputeNode;
  private populateGridCompute!: ComputeNode;
  private updateAgentsCompute!: ComputeNode;
  private infectSeedsCompute!: ComputeNode;
  private relocateCompute!: ComputeNode;

  private readonly stepUniform = uniform(1 / 30);
  private readonly speedUniform = uniform(DEFAULT_SIMULATION_SETTINGS.agentSpeed);
  private readonly infectionRadiusUniform = uniform(DEFAULT_SIMULATION_SETTINGS.infectionRadius);
  private readonly infectionRateUniform = uniform(DEFAULT_SIMULATION_SETTINGS.infectionRate);
  private readonly agentCenterUniform = uniform(new THREE.Vector2());
  private readonly domainHalfSpanUniform = uniform(DEFAULT_DOMAIN_HALF_SPAN);
  private readonly gridCellSizeUniform = uniform(SIMULATION_DEFAULT_DOMAIN_SPAN / SIMULATION_GRID_RESOLUTION);
  private readonly infectionSearchUniform = uniform(1);
  private readonly timeUniform = uniform(0);
  private readonly seedCountUniform = uniform(0);
  private readonly seedSaltUniform = uniform(1);
  private readonly frameUniform = uniform(0);
  private readonly maskValues = new Uint32Array(GRID_SIZE);

  private positionData!: Float32Array;
  private stateData!: Float32Array;
  private agentModel!: AgentModel;
  private agentCount: number;
  private computeAccumulator = 0;
  private manualInfectionCount = 0;
  private domainHalfSpan = DEFAULT_DOMAIN_HALF_SPAN;
  private hasMask = false;
  private infectedCountPending = false;
  private lastInfectedCountRead = 0;
  private lastCounts: SimulationCounts = { agents: -1, infected: -1 };
  private running = false;
  private currentAgentSpeed: number = DEFAULT_SIMULATION_SETTINGS.agentSpeed;
  private infectionRadius: number = DEFAULT_SIMULATION_SETTINGS.infectionRadius;
  private infectionRate: number = DEFAULT_SIMULATION_SETTINGS.infectionRate;
  private initialInfectedCount: number = DEFAULT_SIMULATION_SETTINGS.initialInfectedCount;
  infectedCount = 0;

  constructor(private readonly renderer: WebGPURenderer, count: number = DEFAULT_SIMULATION_SETTINGS.agentCount) {
    super();
    this.agentCount = this.normalizeAgentCount(count);
    this.build();
  }

  get count(): number { return this.agentCount; }

  /** Render-ready agent buffers; rebind the renderer whenever this identity changes. */
  get model(): AgentModel { return this.agentModel; }

  setAgentCount(count: number): void {
    const nextCount = this.normalizeAgentCount(count);
    if (nextCount === this.agentCount) return;
    this.agentCount = nextCount;
    this.computeAccumulator = 0;
    this.build();
  }

  /**
   * Applies a mask covering the current view domain. Agent positions are left
   * untouched so dots stay anchored to the ground while the view changes.
   */
  setGeometryMask(mask: GeometryMask): void {
    if (mask.resolution !== SIMULATION_GRID_RESOLUTION) {
      console.warn(`Ignoring geometry mask with resolution ${mask.resolution}; expected ${SIMULATION_GRID_RESOLUTION}`);
      return;
    }
    this.maskValues.set(mask.blocked);
    const attribute = this.walkabilityGrid.value as THREE.StorageInstancedBufferAttribute;
    (attribute.array as Uint32Array).set(this.maskValues);
    attribute.needsUpdate = true;

    const isFirstMask = !this.hasMask;
    this.hasMask = true;
    const cellSize = mask.span / mask.resolution;
    this.domainHalfSpan = mask.span / 2;
    this.domainHalfSpanUniform.value = this.domainHalfSpan;
    this.gridCellSizeUniform.value = cellSize;
    this.infectionSearchUniform.value = Math.max(1, Math.ceil(MAX_INFECTION_RADIUS / cellSize));
    this.agentCenterUniform.value.set(mask.centerX, mask.centerZ);

    // Agents spawned before the first mask could not know where buildings are.
    if (isFirstMask) {
      this.reset(mask.centerX, mask.centerZ);
    } else {
      this.renderer.compute(this.relocateCompute);
    }
  }

  setAgentSpeed(speed: number): void {
    this.currentAgentSpeed = clampValue(speed, SIMULATION_SETTING_RANGES.agentSpeed.min, SIMULATION_SETTING_RANGES.agentSpeed.max);
    this.speedUniform.value = this.currentAgentSpeed;
  }

  setInfectionRadius(radius: number): void {
    this.infectionRadius = clampValue(radius, SIMULATION_SETTING_RANGES.infectionRadius.min, SIMULATION_SETTING_RANGES.infectionRadius.max);
    this.infectionRadiusUniform.value = this.infectionRadius;
  }

  setInfectionRate(rate: number): void {
    this.infectionRate = clampValue(rate, SIMULATION_SETTING_RANGES.infectionRate.min, SIMULATION_SETTING_RANGES.infectionRate.max);
    this.infectionRateUniform.value = this.infectionRate;
  }

  setInitialInfectedCount(count: number): void {
    this.initialInfectedCount = clampValue(
      Math.round(count),
      SIMULATION_SETTING_RANGES.initialInfectedCount.min,
      SIMULATION_SETTING_RANGES.initialInfectedCount.max,
    );
  }

  addRandomInfectedDots(count: number): void {
    this.manualInfectionCount += Math.max(0, Math.floor(count));
    this.seedCountUniform.value = this.manualInfectionCount;
    this.seedSaltUniform.value += 1009;
  }

  /** Respawns every agent around the scene-local center of the current domain. */
  reset(centerX: number, centerZ: number): void {
    this.agentCenterUniform.value.set(centerX, centerZ);
    this.computeAccumulator = 0;
    this.timeUniform.value = 0;
    this.frameUniform.value = 0;
    this.manualInfectionCount = 0;
    this.seedCountUniform.value = 0;
    this.seedSaltUniform.value += 1009;

    for (let id = 0; id < this.agentCount; id += 1) {
      this.spawnAgent(id, centerX, centerZ);
    }
    this.seedInitialInfections();
    this.infectedCount = Math.min(this.agentCount, this.initialInfectedCount);

    const positionAttribute = this.positions.value as THREE.StorageInstancedBufferAttribute;
    const stateAttribute = this.states.value as THREE.StorageInstancedBufferAttribute;
    (positionAttribute.array as Float32Array).set(this.positionData);
    (stateAttribute.array as Float32Array).set(this.stateData);
    positionAttribute.needsUpdate = true;
    stateAttribute.needsUpdate = true;
    this.reportCounts(this.infectedCount);
  }

  start(): void {
    this.running = true;
    // Counts may have been reported before a listener was attached.
    this.lastCounts = { agents: -1, infected: -1 };
    this.reportCounts(this.infectedCount);
  }

  stop(): void {
    this.running = false;
  }

  /** Releases the GPU compute nodes and their storage buffers. */
  dispose(): void {
    this.running = false;
    for (const node of [this.clearGridCompute, this.populateGridCompute, this.updateAgentsCompute, this.infectSeedsCompute, this.relocateCompute]) {
      node.dispose();
    }
    for (const buffer of [this.positions, this.states, this.infectionGrid, this.walkabilityGrid]) {
      buffer.dispose();
    }
    this.removeAllListeners();
  }

  compute(dt: number): void {
    if (!this.running) return;
    this.computeAccumulator += Math.min(Math.max(dt, 0), 0.1);
    const fixedStep = 1 / 30;
    let steps = 0;
    while (this.computeAccumulator >= fixedStep && steps < 2) {
      this.stepUniform.value = fixedStep;
      this.timeUniform.value += fixedStep;
      this.frameUniform.value += 1;
      this.renderer.compute(this.clearGridCompute);
      this.renderer.compute(this.populateGridCompute);
      this.renderer.compute(this.updateAgentsCompute);
      if (this.manualInfectionCount > 0) {
        this.renderer.compute(this.infectSeedsCompute);
        this.manualInfectionCount = 0;
        this.seedCountUniform.value = 0;
      }
      this.computeAccumulator -= fixedStep;
      steps += 1;
    }
    this.scheduleInfectedCountReadback();
    this.reportCounts(this.infectedCount);
  }

  private build(): void {
    const count = this.agentCount;
    const initialPositions = new Float32Array(count * 3);
    const initialStates = new Float32Array(count * 4);
    this.positionData = initialPositions;
    this.stateData = initialStates;
    for (let id = 0; id < count; id += 1) {
      this.spawnAgent(id, this.agentCenterUniform.value.x, this.agentCenterUniform.value.y);
    }
    this.seedInitialInfections();
    this.infectedCount = Math.min(count, this.initialInfectedCount);

    this.positions = instancedArray(initialPositions, 'vec3');
    this.states = instancedArray(initialStates, 'vec4');
    this.infectionGrid = instancedArray(new Uint32Array(GRID_SIZE), 'uint').toAtomic();
    this.walkabilityGrid = instancedArray(this.maskValues, 'uint').toReadOnly();

    this.clearGridCompute = Fn(() => {
      atomicStore(this.infectionGrid.element(instanceIndex), uint(0));
    })().compute(GRID_SIZE);

    this.populateGridCompute = Fn(() => {
      const position = this.positions.element(instanceIndex);
      const state = this.states.element(instanceIndex);
      const cellX = int(clamp(floor(position.x.sub(this.agentCenterUniform.x).add(this.domainHalfSpanUniform).div(this.gridCellSizeUniform)), 0, SIMULATION_GRID_RESOLUTION - 1));
      const cellZ = int(clamp(floor(position.z.sub(this.agentCenterUniform.y).add(this.domainHalfSpanUniform).div(this.gridCellSizeUniform)), 0, SIMULATION_GRID_RESOLUTION - 1));
      const cellIndex = uint(cellZ.mul(SIMULATION_GRID_RESOLUTION).add(cellX));
      If(state.w.greaterThan(0.5), () => {
        atomicMax(this.infectionGrid.element(cellIndex), uint(instanceIndex).add(uint(1)));
      });
    })().compute(count);

    this.updateAgentsCompute = Fn(() => {
      const position = this.positions.element(instanceIndex);
      const state = this.states.element(instanceIndex);
      const simulationDelta = min(this.stepUniform, MAX_SIMULATION_STEP * MAX_SUBSTEPS);
      const substeps = int(clamp(ceil(simulationDelta.div(MAX_SIMULATION_STEP)), 1, MAX_SUBSTEPS));
      const delta = simulationDelta.div(float(substeps));
      const nearbyInfected = uint(0).toVar();
      const contactCellX = int(floor(position.x.sub(this.agentCenterUniform.x).add(this.domainHalfSpanUniform).div(this.gridCellSizeUniform)));
      const contactCellZ = int(floor(position.z.sub(this.agentCenterUniform.y).add(this.domainHalfSpanUniform).div(this.gridCellSizeUniform)));

      const searchCells = int(this.infectionSearchUniform);
      Loop({ start: searchCells.negate(), end: searchCells.add(1), type: 'int', condition: '<' }, ({ i: dz }) => {
        Loop({ start: searchCells.negate(), end: searchCells.add(1), type: 'int', condition: '<' }, ({ i: dx }) => {
          const sampleX = contactCellX.add(dx);
          const sampleZ = contactCellZ.add(dz);
          const inGrid = sampleX.greaterThanEqual(0)
            .and(sampleX.lessThan(SIMULATION_GRID_RESOLUTION))
            .and(sampleZ.greaterThanEqual(0))
            .and(sampleZ.lessThan(SIMULATION_GRID_RESOLUTION));
          If(inGrid, () => {
            const sampleIndex = uint(sampleZ.mul(SIMULATION_GRID_RESOLUTION).add(sampleX));
            const infectedAgent = atomicLoad(this.infectionGrid.element(sampleIndex));
            If(infectedAgent.greaterThan(uint(0)), () => {
              const otherPosition = this.positions.element(infectedAgent.sub(uint(1)));
              const distance = position.sub(otherPosition).length();
              If(distance.lessThan(this.infectionRadiusUniform), () => nearbyInfected.addAssign(uint(1)));
            });
          });
        });
      });

      If(state.w.lessThan(0.5).and(nearbyInfected.greaterThan(uint(0))), () => {
        const chance = min(float(nearbyInfected).mul(this.infectionRateUniform).mul(simulationDelta), 1);
        const roll = hash(float(instanceIndex).add(this.frameUniform).add(7919));
        If(roll.lessThan(chance), () => state.w.assign(1));
      });

      Loop({ start: int(0), end: substeps, type: 'int', condition: '<' }, () => {
        const heading = state.x.toVar();
        const turnTimer = state.z.sub(delta).toVar();
        If(turnTimer.lessThanEqual(0), () => {
          const randomTurn = hash(float(instanceIndex).add(this.timeUniform)).sub(0.5).mul(1.8);
          heading.addAssign(randomTurn);
          turnTimer.assign(hash(float(instanceIndex).add(this.timeUniform).add(17)).mul(2).add(0.5));
        });
        state.x.assign(heading);
        state.z.assign(turnTimer);

        const candidate = vec3(0).toVar();
        candidate.assign(position.add(vec3(cos(heading), 0, sin(heading)).mul(state.y).mul(this.speedUniform).mul(delta)));
        const distanceFromCenter = vec2(
          candidate.x.sub(this.agentCenterUniform.x),
          candidate.z.sub(this.agentCenterUniform.y),
        ).length();
        If(distanceFromCenter.greaterThan(this.domainHalfSpanUniform), () => {
          const inwardHeading = atan(
            position.z.sub(this.agentCenterUniform.y).negate(),
            position.x.sub(this.agentCenterUniform.x).negate(),
          ).add(
            hash(float(instanceIndex).add(this.timeUniform).add(31)).sub(0.5).mul(0.7),
          );
          state.x.assign(inwardHeading);
          candidate.assign(position.add(vec3(cos(inwardHeading), 0, sin(inwardHeading)).mul(state.y).mul(this.speedUniform).mul(delta)));
        });

        const candidateX = int(clamp(floor(candidate.x.sub(this.agentCenterUniform.x).add(this.domainHalfSpanUniform).div(this.gridCellSizeUniform)), 0, SIMULATION_GRID_RESOLUTION - 1));
        const candidateZ = int(clamp(floor(candidate.z.sub(this.agentCenterUniform.y).add(this.domainHalfSpanUniform).div(this.gridCellSizeUniform)), 0, SIMULATION_GRID_RESOLUTION - 1));
        const candidateIndex = uint(candidateZ.mul(SIMULATION_GRID_RESOLUTION).add(candidateX));
        const blocked = this.walkabilityGrid.element(candidateIndex).greaterThan(uint(0));
        If(blocked, () => {
          state.x.addAssign(hash(float(instanceIndex).add(this.timeUniform).add(307)).sub(0.5).mul(Math.PI));
          state.z.assign(0.25);
        }).Else(() => position.assign(candidate));
      });
    })().compute(count);

    // Cleans up after a mask change: agents left outside the domain are brought
    // back in (they are off-screen), agents left inside a building are nudged to
    // nearby walkable ground. Neither case teleports agents across the view.
    this.relocateCompute = Fn(() => {
      const position = this.positions.element(instanceIndex);
      const offsetX = position.x.sub(this.agentCenterUniform.x);
      const offsetZ = position.z.sub(this.agentCenterUniform.y);
      const inDomain = offsetX.abs().lessThanEqual(this.domainHalfSpanUniform).and(offsetZ.abs().lessThanEqual(this.domainHalfSpanUniform));
      If(inDomain.not(), () => {
        // Pull agents that fell outside the view back to the nearest edge.
        const edge = this.domainHalfSpanUniform.mul(0.98);
        position.assign(vec3(
          clamp(position.x, this.agentCenterUniform.x.sub(edge), this.agentCenterUniform.x.add(edge)),
          0,
          clamp(position.z, this.agentCenterUniform.y.sub(edge), this.agentCenterUniform.y.add(edge)),
        ));
      }).Else(() => {
        const cellX = int(clamp(floor(offsetX.add(this.domainHalfSpanUniform).div(this.gridCellSizeUniform)), 0, SIMULATION_GRID_RESOLUTION - 1));
        const cellZ = int(clamp(floor(offsetZ.add(this.domainHalfSpanUniform).div(this.gridCellSizeUniform)), 0, SIMULATION_GRID_RESOLUTION - 1));
        const cellIndex = uint(cellZ.mul(SIMULATION_GRID_RESOLUTION).add(cellX));
        If(this.walkabilityGrid.element(cellIndex).greaterThan(uint(0)), () => {
          const angle = hash(float(instanceIndex).add(601)).mul(Math.PI * 2);
          const distance = hash(float(instanceIndex).add(701)).mul(this.gridCellSizeUniform).mul(LOCAL_ESCAPE_CELLS);
          const nearbyX = position.x.add(cos(angle).mul(distance));
          const nearbyZ = position.z.add(sin(angle).mul(distance));
          const nearbyCellX = int(clamp(floor(nearbyX.sub(this.agentCenterUniform.x).add(this.domainHalfSpanUniform).div(this.gridCellSizeUniform)), 0, SIMULATION_GRID_RESOLUTION - 1));
          const nearbyCellZ = int(clamp(floor(nearbyZ.sub(this.agentCenterUniform.y).add(this.domainHalfSpanUniform).div(this.gridCellSizeUniform)), 0, SIMULATION_GRID_RESOLUTION - 1));
          const nearbyIndex = uint(nearbyCellZ.mul(SIMULATION_GRID_RESOLUTION).add(nearbyCellX));
          If(this.walkabilityGrid.element(nearbyIndex).equal(uint(0)), () => {
            position.assign(vec3(nearbyX, 0, nearbyZ));
          }).Else(() => {
            const retryAngle = hash(float(instanceIndex).add(863)).mul(Math.PI * 2);
            const retryDistance = hash(float(instanceIndex).add(929)).mul(this.gridCellSizeUniform).mul(LOCAL_ESCAPE_CELLS);
            const retryX = position.x.add(cos(retryAngle).mul(retryDistance));
            const retryZ = position.z.add(sin(retryAngle).mul(retryDistance));
            const retryCellX = int(clamp(floor(retryX.sub(this.agentCenterUniform.x).add(this.domainHalfSpanUniform).div(this.gridCellSizeUniform)), 0, SIMULATION_GRID_RESOLUTION - 1));
            const retryCellZ = int(clamp(floor(retryZ.sub(this.agentCenterUniform.y).add(this.domainHalfSpanUniform).div(this.gridCellSizeUniform)), 0, SIMULATION_GRID_RESOLUTION - 1));
            const retryIndex = uint(retryCellZ.mul(SIMULATION_GRID_RESOLUTION).add(retryCellX));
            If(this.walkabilityGrid.element(retryIndex).equal(uint(0)), () => {
              position.assign(vec3(retryX, 0, retryZ));
            });
          });
        });
      });
    })().compute(count);

    this.infectSeedsCompute = Fn(() => {
      const added = uint(0).toVar();
      const target = uint(this.seedCountUniform);
      Loop({ start: int(0), end: int(count), type: 'int', condition: '<' }, ({ i }) => {
        const agentIndex = int(i.mul(7919).add(int(this.seedSaltUniform)).mod(count));
        const state = this.states.element(uint(agentIndex));
        If(state.w.lessThan(0.5).and(added.lessThan(target)), () => {
          state.w.assign(1);
          added.addAssign(uint(1));
        });
        If(added.greaterThanEqual(target), () => Break());
      });
    })().compute(1);

    this.agentModel = {
      count,
      position: this.positions.toAttribute(),
      infection: this.states.element(instanceIndex).w,
    };
    // A model update rebinds the renderer, so counts must be reported again.
    this.lastCounts = { agents: -1, infected: -1 };
    this.emit('model', this.agentModel);
    this.reportCounts(this.infectedCount);
  }

  private spawnAgent(id: number, centerX: number, centerZ: number): void {
    let x = centerX;
    let z = centerZ;
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const angle = Math.random() * Math.PI * 2;
      const radius = Math.sqrt(Math.random()) * this.domainHalfSpan;
      x = centerX + Math.cos(angle) * radius;
      z = centerZ + Math.sin(angle) * radius;
      if (!this.isBlocked(x, z, centerX, centerZ)) break;
    }
    this.positionData[id * 3] = x;
    this.positionData[id * 3 + 1] = 0;
    this.positionData[id * 3 + 2] = z;
    this.stateData[id * 4] = Math.random() * Math.PI * 2;
    this.stateData[id * 4 + 1] = DOT_SPEED_MIN + Math.random() * (DOT_SPEED_MAX - DOT_SPEED_MIN);
    this.stateData[id * 4 + 2] = Math.random() * 2;
    this.stateData[id * 4 + 3] = 0;
  }

  private isBlocked(x: number, z: number, centerX: number, centerZ: number): boolean {
    const cellSize = (this.domainHalfSpan * 2) / SIMULATION_GRID_RESOLUTION;
    const cellX = Math.floor((x - centerX + this.domainHalfSpan) / cellSize);
    const cellZ = Math.floor((z - centerZ + this.domainHalfSpan) / cellSize);
    if (cellX < 0 || cellZ < 0 || cellX >= SIMULATION_GRID_RESOLUTION || cellZ >= SIMULATION_GRID_RESOLUTION) return false;
    return this.maskValues[cellZ * SIMULATION_GRID_RESOLUTION + cellX] > 0;
  }

  private seedInitialInfections(): void {
    let seeded = 0;
    const target = Math.min(this.agentCount, this.initialInfectedCount);
    while (seeded < target) {
      const index = Math.floor(Math.random() * this.agentCount);
      const stateIndex = index * 4 + 3;
      if (this.stateData[stateIndex] > 0.5) continue;
      this.stateData[stateIndex] = 1;
      seeded += 1;
    }
  }

  private scheduleInfectedCountReadback(): void {
    if (this.infectedCountPending) return;
    const now = performance.now();
    if (now - this.lastInfectedCountRead < 500) return;
    this.lastInfectedCountRead = now;
    this.infectedCountPending = true;
    const attribute = this.states.value as THREE.StorageInstancedBufferAttribute;
    this.renderer
      .getArrayBufferAsync(attribute)
      .then((buffer): void => {
        const states = new Float32Array(buffer);
        let count = 0;
        for (let i = 3; i < states.length; i += 4) {
          if (states[i] > 0.5) count += 1;
        }
        this.infectedCount = count;
        this.infectedCountPending = false;
        this.reportCounts(count);
      })
      .catch((): void => {
        this.infectedCountPending = false;
      });
  }

  private reportCounts(infected: number): void {
    const counts = { agents: this.agentCount, infected };
    if (counts.agents === this.lastCounts.agents && counts.infected === this.lastCounts.infected) return;
    this.lastCounts = counts;
    this.emit('counts', counts);
  }

  private normalizeAgentCount(count: number): number {
    const value = Number.isFinite(count) ? count : DEFAULT_SIMULATION_SETTINGS.agentCount;
    const { min, max, step } = SIMULATION_SETTING_RANGES.agentCount;
    const bounded = clampValue(Math.round(value), min, max);
    return clampValue(Math.round(bounded / step) * step, min, max);
  }
}
