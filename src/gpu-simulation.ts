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
  select,
  sin,
  sqrt,
  uint,
  uniform,
  vec2,
  vec3,
} from 'three/tsl';
import * as THREE from 'three/webgpu';

import { DEFAULT_SIMULATION_SETTINGS, SIMULATION_SETTING_RANGES } from './simulation.settings.ts';
import type { LoadedTile, WalkabilityMask } from './tiles.types.ts';
import { tileLocalPosition, tileSpan, type TileZoomRange, xyzFromWorldPosition } from './utils.ts';

const WANDER_RADIUS = 220;
const INFECTION_GRID_CELL_SIZE = DEFAULT_SIMULATION_SETTINGS.infectionRadius;
const DOT_RADIUS = 0.05;
const DOT_SPEED_MIN = 0.6;
const DOT_SPEED_MAX = 1.5;
const GRID_RESOLUTION = 512;
const GRID_SIZE = GRID_RESOLUTION * GRID_RESOLUTION;
const GRID_CELL_SIZE = (WANDER_RADIUS * 2) / GRID_RESOLUTION;
const INFECTION_GRID_RESOLUTION = Math.ceil((WANDER_RADIUS * 2) / INFECTION_GRID_CELL_SIZE);
const INFECTION_GRID_SIZE = INFECTION_GRID_RESOLUTION * INFECTION_GRID_RESOLUTION;
const INFECTION_CELL_SIZE = (WANDER_RADIUS * 2) / INFECTION_GRID_RESOLUTION;
const INFECTION_GRID_SEARCH_CELLS = Math.ceil(SIMULATION_SETTING_RANGES.infectionRadius.max / INFECTION_CELL_SIZE);
const MAX_SIMULATION_STEP = 0.05;
const MAX_SUBSTEPS = 16;
const DEFAULT_ZOOM_RANGE: TileZoomRange = { minZoom: 13, maxZoom: 14 };

interface GpuTile { x: number; y: number; z: number; mask: WalkabilityMask }

/** GPU-resident random walkers; CPU work is limited to occasional walkability-mask uploads. */
export class GpuSimulation {
  private readonly positions;
  private readonly states;
  private readonly infectionGrid;
  private readonly walkabilityGrid;
  private readonly stepUniform = uniform(1 / 30);
  private computeAccumulator = 0;
  private readonly speedUniform = uniform(DEFAULT_SIMULATION_SETTINGS.agentSpeed);
  private readonly infectionRadiusUniform = uniform(DEFAULT_SIMULATION_SETTINGS.infectionRadius);
  private readonly infectionRateUniform = uniform(DEFAULT_SIMULATION_SETTINGS.infectionRate);
  private readonly agentCenterUniform = uniform(new THREE.Vector2());
  private readonly timeUniform = uniform(0);
  private readonly seedCountUniform = uniform(0);
  private readonly seedSaltUniform = uniform(1);
  private readonly glowScaleUniform = uniform(new THREE.Vector2(1.2, 1.2));
  private readonly maskValues = new Uint32Array(GRID_SIZE);
  private readonly positionData: Float32Array;
  private readonly stateData: Float32Array;
  private readonly tiles = new Map<string, GpuTile>();
  private readonly frameUniform = uniform(0);
  private readonly clearGridCompute;
  private readonly populateGridCompute;
  private readonly updateAgentsCompute;
  private readonly infectSeedsCompute;
  private readonly dotSprite: THREE.Sprite;
  private readonly glowSprite: THREE.Sprite;
  private tileZoomRange = DEFAULT_ZOOM_RANGE;
  private tileZoomLevel = 14;
  private centerX = 0;
  private centerZ = 0;
  private manualInfectionCount = 0;
  private initialInfectedCount: number;
  private running = false;
  private maskTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly renderer: THREE.WebGPURenderer,
    private readonly scene: THREE.Scene,
    readonly count: number,
    initialInfectedCount: number = DEFAULT_SIMULATION_SETTINGS.initialInfectedCount,
  ) {
    this.initialInfectedCount = initialInfectedCount;
    const initialPositions = new Float32Array(count * 3);
    const initialStates = new Float32Array(count * 4);
    this.positionData = initialPositions;
    this.stateData = initialStates;
    for (let id = 0; id < count; id += 1) {
      const angle = Math.random() * Math.PI * 2;
      const radius = Math.sqrt(Math.random()) * WANDER_RADIUS;
      initialPositions[id * 3] = Math.cos(angle) * radius;
      initialPositions[id * 3 + 1] = 0;
      initialPositions[id * 3 + 2] = Math.sin(angle) * radius;
      initialStates[id * 4] = Math.random() * Math.PI * 2;
      initialStates[id * 4 + 1] = DOT_SPEED_MIN + Math.random() * (DOT_SPEED_MAX - DOT_SPEED_MIN);
      initialStates[id * 4 + 2] = Math.random() * 2;
      initialStates[id * 4 + 3] = 0;
    }
    this.seedInitialInfections();

    this.positions = instancedArray(initialPositions, 'vec3');
    this.states = instancedArray(initialStates, 'vec4');
    this.infectionGrid = instancedArray(new Uint32Array(INFECTION_GRID_SIZE), 'uint').toAtomic();
    this.walkabilityGrid = instancedArray(this.maskValues, 'uint').toReadOnly();

    this.clearGridCompute = Fn(() => {
      atomicStore(this.infectionGrid.element(instanceIndex), uint(0));
    })().compute(INFECTION_GRID_SIZE);

    this.populateGridCompute = Fn(() => {
      const position = this.positions.element(instanceIndex);
      const state = this.states.element(instanceIndex);
      const cellX = int(clamp(floor(position.x.sub(this.agentCenterUniform.x).add(WANDER_RADIUS).div(INFECTION_CELL_SIZE)), 0, INFECTION_GRID_RESOLUTION - 1));
      const cellZ = int(clamp(floor(position.z.sub(this.agentCenterUniform.y).add(WANDER_RADIUS).div(INFECTION_CELL_SIZE)), 0, INFECTION_GRID_RESOLUTION - 1));
      const cellIndex = uint(cellZ.mul(INFECTION_GRID_RESOLUTION).add(cellX));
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
      const contactCellX = int(floor(position.x.sub(this.agentCenterUniform.x).add(WANDER_RADIUS).div(INFECTION_CELL_SIZE)));
      const contactCellZ = int(floor(position.z.sub(this.agentCenterUniform.y).add(WANDER_RADIUS).div(INFECTION_CELL_SIZE)));

      Loop({ start: int(-INFECTION_GRID_SEARCH_CELLS), end: int(INFECTION_GRID_SEARCH_CELLS + 1), type: 'int', condition: '<' }, ({ i: dz }) => {
        Loop({ start: int(-INFECTION_GRID_SEARCH_CELLS), end: int(INFECTION_GRID_SEARCH_CELLS + 1), type: 'int', condition: '<' }, ({ i: dx }) => {
          const sampleX = contactCellX.add(dx);
          const sampleZ = contactCellZ.add(dz);
          const inGrid = sampleX.greaterThanEqual(0)
            .and(sampleX.lessThan(INFECTION_GRID_RESOLUTION))
            .and(sampleZ.greaterThanEqual(0))
            .and(sampleZ.lessThan(INFECTION_GRID_RESOLUTION));
          If(inGrid, () => {
            const sampleIndex = uint(sampleZ.mul(INFECTION_GRID_RESOLUTION).add(sampleX));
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
        If(distanceFromCenter.greaterThan(WANDER_RADIUS), () => {
          const inwardHeading = atan(
            position.z.sub(this.agentCenterUniform.y).negate(),
            position.x.sub(this.agentCenterUniform.x).negate(),
          ).add(
            hash(float(instanceIndex).add(this.timeUniform).add(31)).sub(0.5).mul(0.7),
          );
          state.x.assign(inwardHeading);
          candidate.assign(position.add(vec3(cos(inwardHeading), 0, sin(inwardHeading)).mul(state.y).mul(this.speedUniform).mul(delta)));
        });

        const candidateX = int(clamp(floor(candidate.x.sub(this.agentCenterUniform.x).add(WANDER_RADIUS).div(GRID_CELL_SIZE)), 0, GRID_RESOLUTION - 1));
        const candidateZ = int(clamp(floor(candidate.z.sub(this.agentCenterUniform.y).add(WANDER_RADIUS).div(GRID_CELL_SIZE)), 0, GRID_RESOLUTION - 1));
        const candidateIndex = uint(candidateZ.mul(GRID_RESOLUTION).add(candidateX));
        const blocked = this.walkabilityGrid.element(candidateIndex).greaterThan(uint(0));
        If(blocked, () => {
          const currentX = int(clamp(floor(position.x.sub(this.agentCenterUniform.x).add(WANDER_RADIUS).div(GRID_CELL_SIZE)), 0, GRID_RESOLUTION - 1));
          const currentZ = int(clamp(floor(position.z.sub(this.agentCenterUniform.y).add(WANDER_RADIUS).div(GRID_CELL_SIZE)), 0, GRID_RESOLUTION - 1));
          const currentIndex = uint(currentZ.mul(GRID_RESOLUTION).add(currentX));
          const currentBlocked = this.walkabilityGrid.element(currentIndex).greaterThan(uint(0));
          If(currentBlocked, () => {
            const angle = hash(float(instanceIndex).add(this.timeUniform).add(101)).mul(Math.PI * 2);
            const radius = sqrt(hash(float(instanceIndex).add(this.timeUniform).add(211))).mul(WANDER_RADIUS);
            const spawn = vec3(
              cos(angle).mul(radius).add(this.agentCenterUniform.x),
              0,
              sin(angle).mul(radius).add(this.agentCenterUniform.y),
            );
            const spawnX = int(clamp(floor(spawn.x.sub(this.agentCenterUniform.x).add(WANDER_RADIUS).div(GRID_CELL_SIZE)), 0, GRID_RESOLUTION - 1));
            const spawnZ = int(clamp(floor(spawn.z.sub(this.agentCenterUniform.y).add(WANDER_RADIUS).div(GRID_CELL_SIZE)), 0, GRID_RESOLUTION - 1));
            const spawnIndex = uint(spawnZ.mul(GRID_RESOLUTION).add(spawnX));
            If(this.walkabilityGrid.element(spawnIndex).equal(uint(0)), () => position.assign(spawn));
          });
          state.x.addAssign(hash(float(instanceIndex).add(this.timeUniform).add(307)).sub(0.5).mul(Math.PI));
          state.z.assign(0.25);
        }).Else(() => position.assign(candidate));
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

    const glowTexture = GpuSimulation.makeGlowTexture();
    const dotMaterial = new THREE.SpriteNodeMaterial();
    dotMaterial.positionNode = this.positions.toAttribute();
    dotMaterial.colorNode = select(this.states.element(instanceIndex).w.greaterThan(0.5), vec3(0, 1, 0), vec3(1));
    dotMaterial.scaleNode = uniform(new THREE.Vector2(DOT_RADIUS * 2, DOT_RADIUS * 2));
    dotMaterial.opacityNode = float(1);
    dotMaterial.transparent = true;
    this.dotSprite = new THREE.Sprite(dotMaterial);
    this.dotSprite.count = count;
    this.dotSprite.frustumCulled = false;

    const glowMaterial = new THREE.SpriteNodeMaterial({ map: glowTexture });
    glowMaterial.positionNode = this.positions.toAttribute();
    glowMaterial.colorNode = select(this.states.element(instanceIndex).w.greaterThan(0.5), vec3(0, 1, 0), vec3(1));
    glowMaterial.scaleNode = this.glowScaleUniform;
    glowMaterial.transparent = true;
    glowMaterial.depthWrite = false;
    glowMaterial.blending = THREE.AdditiveBlending;
    glowMaterial.toneMapped = false;
    this.glowSprite = new THREE.Sprite(glowMaterial);
    this.glowSprite.count = count;
    this.glowSprite.frustumCulled = false;
    this.glowSprite.renderOrder = 1;

    this.scene.add(this.glowSprite, this.dotSprite);
  }

  start(): void {
    this.running = true;
  }

  stop(): void {
    this.running = false;
  }

  setAgentSpeed(speed: number): void {
    this.speedUniform.value = speed;
  }

  setInfectionRadius(radius: number): void {
    this.infectionRadiusUniform.value = radius;
  }

  setInfectionRate(rate: number): void {
    this.infectionRateUniform.value = rate;
  }

  setInitialInfectedCount(count: number): void {
    this.initialInfectedCount = count;
  }

  setDotBrightness(factor: number): void {
    this.glowScaleUniform.value.setScalar(1.2 + Math.max(0, Math.min(1, factor)) * 2.8);
  }

  addRandomInfectedDots(count: number): void {
    this.manualInfectionCount += Math.max(0, Math.floor(count));
    this.seedCountUniform.value = this.manualInfectionCount;
    this.seedSaltUniform.value += 1009;
  }

  setCenter(x: number, z: number): void {
    this.centerX = x;
    this.centerZ = z;
    this.agentCenterUniform.value.set(0, 0);
    this.scheduleMaskRebuild();
    this.timeUniform.value += 13.7;
  }

  reset(x: number, z: number, localX: number, localZ: number): void {
    this.centerX = x;
    this.centerZ = z;
    this.agentCenterUniform.value.set(localX, localZ);
    this.computeAccumulator = 0;
    this.timeUniform.value = 0;
    this.frameUniform.value = 0;
    this.manualInfectionCount = 0;
    this.seedCountUniform.value = 0;
    this.seedSaltUniform.value += 1009;

    for (let id = 0; id < this.count; id += 1) {
      const angle = Math.random() * Math.PI * 2;
      const radius = Math.sqrt(Math.random()) * WANDER_RADIUS;
      this.positionData[id * 3] = localX + Math.cos(angle) * radius;
      this.positionData[id * 3 + 1] = 0;
      this.positionData[id * 3 + 2] = localZ + Math.sin(angle) * radius;
      this.stateData[id * 4] = Math.random() * Math.PI * 2;
      this.stateData[id * 4 + 1] = DOT_SPEED_MIN + Math.random() * (DOT_SPEED_MAX - DOT_SPEED_MIN);
      this.stateData[id * 4 + 2] = Math.random() * 2;
      this.stateData[id * 4 + 3] = 0;
    }
    this.seedInitialInfections();

    const positionAttribute = this.positions.value as THREE.StorageInstancedBufferAttribute;
    const stateAttribute = this.states.value as THREE.StorageInstancedBufferAttribute;
    (positionAttribute.array as Float32Array).set(this.positionData);
    (stateAttribute.array as Float32Array).set(this.stateData);
    positionAttribute.needsUpdate = true;
    stateAttribute.needsUpdate = true;
    this.scheduleMaskRebuild();
  }

  setSpeedRange(range: TileZoomRange): void {
    this.tileZoomRange = range;
  }

  setTileZoomRange(range: TileZoomRange): void {
    this.tileZoomRange = range;
    this.setTileZoom(this.tileZoomLevel);
  }

  setTileZoom(zoom: number): void {
    this.tileZoomLevel = Math.max(this.tileZoomRange.minZoom, Math.min(this.tileZoomRange.maxZoom, Math.floor(zoom)));
    this.scheduleMaskRebuild();
  }

  setActiveTileKeys(keys: Iterable<string>): void {
    const active = new Set(keys);
    for (const key of this.tiles.keys()) {
      if (!active.has(key)) this.tiles.delete(key);
    }
    this.scheduleMaskRebuild();
  }

  addTile(tile: LoadedTile): void {
    this.tiles.set(tile.key, {
      x: tile.x,
      y: tile.y,
      z: tile.z,
      mask: tile.data.walkability,
    });
    this.scheduleMaskRebuild();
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
  }

  dispose(): void {
    if (this.maskTimer !== null) clearTimeout(this.maskTimer);
    this.scene.remove(this.dotSprite, this.glowSprite);
    (this.dotSprite.material as THREE.Material).dispose();
    (this.glowSprite.material as THREE.Material).dispose();
  }

  private seedInitialInfections(): void {
    let seeded = 0;
    const target = Math.min(this.count, this.initialInfectedCount);
    while (seeded < target) {
      const index = Math.floor(Math.random() * this.count);
      const stateIndex = index * 4 + 3;
      if (this.stateData[stateIndex] > 0.5) continue;
      this.stateData[stateIndex] = 1;
      seeded += 1;
    }
  }

  private scheduleMaskRebuild(): void {
    if (this.maskTimer !== null) clearTimeout(this.maskTimer);
    this.maskTimer = setTimeout(() => {
      this.maskTimer = null;
      this.rebuildWalkabilityGrid();
    }, 200);
  }

  private rebuildWalkabilityGrid(): void {
    this.maskValues.fill(0);
    const fallbackZoom = this.tileZoomLevel === this.tileZoomRange.minZoom ? this.tileZoomRange.maxZoom : this.tileZoomLevel - 1;
    for (let z = 0; z < GRID_RESOLUTION; z += 1) {
      for (let x = 0; x < GRID_RESOLUTION; x += 1) {
        const worldX = this.centerX + (x + 0.5) * GRID_CELL_SIZE - WANDER_RADIUS;
        const worldZ = this.centerZ + (z + 0.5) * GRID_CELL_SIZE - WANDER_RADIUS;
        const cell = this.findWalkabilityCell(worldX, worldZ, this.tileZoomLevel)
          ?? this.findWalkabilityCell(worldX, worldZ, fallbackZoom);
        const index = z * GRID_RESOLUTION + x;
        this.maskValues[index] = cell === null ? 0 : cell;
      }
    }
    const maskAttribute = this.walkabilityGrid.value as THREE.StorageInstancedBufferAttribute;
    (maskAttribute.array as Uint32Array).set(this.maskValues);
    maskAttribute.needsUpdate = true;
  }

  private findWalkabilityCell(x: number, z: number, zoom: number): number | null {
    const coordinate = xyzFromWorldPosition(x, z, zoom);
    const tile = this.tiles.get(`${zoom}/${coordinate.x}/${coordinate.y}`);
    if (!tile) return null;
    const local = tileLocalPosition(x, z, tile);
    const resolution = tile.mask.resolution;
    const cellX = Math.max(0, Math.min(resolution - 1, Math.floor(local.x * resolution)));
    const cellZ = Math.max(0, Math.min(resolution - 1, Math.floor(local.z * resolution)));
    const index = cellZ * resolution + cellX;
    return tile.mask.blocked[index >>> 3] & (1 << (index & 7)) ? 1 : 0;
  }

  private static makeGlowTexture(): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 64;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not create GPU dot glow texture');
    const gradient = context.createRadialGradient(32, 32, 0, 32, 32, 32);
    gradient.addColorStop(0, 'rgba(255,255,255,0.7)');
    gradient.addColorStop(0.35, 'rgba(255,255,255,0.3)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    context.fillStyle = gradient;
    context.fillRect(0, 0, 64, 64);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    return texture;
  }
}
