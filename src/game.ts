import * as THREE from 'three';

export interface WorldSimulationConfig {
  personCount: number;
  worldHalfSize?: number;
  personRadius?: number;
}

interface BuildingTile {
  originX: number;
  originZ: number;
  bounds: Float32Array;
}

const BUILDING_STRIDE = 5;
const BUILDING_CELL_SIZE = 300;

/** Fixed-step pedestrian movement and tile-derived building collision state. */
export class WorldSimulation {
  tickCount = 0;
  readonly dt: number;
  readonly personCount: number;
  readonly px: Float32Array;
  readonly pz: Float32Array;
  readonly pvx: Float32Array;
  readonly pvz: Float32Array;
  readonly pspeed: Float32Array;
  readonly ptargetX: Float32Array;
  readonly ptargetZ: Float32Array;
  bHeight = new Float32Array(0);
  bMinX = new Float32Array(0);
  bMaxX = new Float32Array(0);
  bMinZ = new Float32Array(0);
  bMaxZ = new Float32Array(0);
  buildingCount = 0;

  private readonly worldHalfSize: number;
  private readonly personRadius: number;
  private readonly buildingTiles = new Map<string, BuildingTile>();
  private buildingCells = new Map<string, number[]>();
  private centerX = 0;
  private centerZ = 0;

  constructor(config: WorldSimulationConfig, dt = 1 / 30) {
    this.dt = dt;
    this.personCount = config.personCount;
    this.worldHalfSize = config.worldHalfSize ?? 900;
    this.personRadius = config.personRadius ?? 9;
    this.px = new Float32Array(this.personCount);
    this.pz = new Float32Array(this.personCount);
    this.pvx = new Float32Array(this.personCount);
    this.pvz = new Float32Array(this.personCount);
    this.pspeed = new Float32Array(this.personCount);
    this.ptargetX = new Float32Array(this.personCount);
    this.ptargetZ = new Float32Array(this.personCount);
    this.resetAt(0, 0);
  }

  resetAt(centerX: number, centerZ: number): void {
    this.centerX = centerX;
    this.centerZ = centerZ;
    this.tickCount = 0;
    this.pvx.fill(0);
    this.pvz.fill(0);

    for (let i = 0; i < this.personCount; i += 1) {
      this.px[i] = this.randomCoord(centerX);
      this.pz[i] = this.randomCoord(centerZ);
      this.pspeed[i] = 18 + Math.random() * 10;
      this.ptargetX[i] = this.randomCoord(centerX);
      this.ptargetZ[i] = this.randomCoord(centerZ);
      this.pushOutOfBuildings(i);
    }
  }

  addBuildingTile(key: string, originX: number, originZ: number, bounds: Float32Array): void {
    this.buildingTiles.set(key, { originX, originZ, bounds });
    this.rebuildBuildingIndex();
  }

  removeBuildingTile(key: string): void {
    if (!this.buildingTiles.delete(key)) return;
    this.rebuildBuildingIndex();
  }

  tick(dt = this.dt): void {
    this.tickCount += 1;
    for (let i = 0; i < this.personCount; i += 1) {
      const dx = this.ptargetX[i] - this.px[i];
      const dz = this.ptargetZ[i] - this.pz[i];
      const distanceSquared = dx * dx + dz * dz;

      if (distanceSquared < 4) {
        this.ptargetX[i] = this.randomCoord(this.centerX);
        this.ptargetZ[i] = this.randomCoord(this.centerZ);
        continue;
      }

      const inverseDistance = 1 / Math.sqrt(distanceSquared);
      const vx = dx * inverseDistance * this.pspeed[i];
      const vz = dz * inverseDistance * this.pspeed[i];
      this.pvx[i] = vx;
      this.pvz[i] = vz;
      this.px[i] += vx * dt;
      this.pz[i] += vz * dt;
      this.pushOutOfBuildings(i);
    }
  }

  private rebuildBuildingIndex(): void {
    let count = 0;
    for (const tile of this.buildingTiles.values()) count += Math.floor(tile.bounds.length / BUILDING_STRIDE);
    this.buildingCount = count;
    this.bMinX = new Float32Array(count);
    this.bMaxX = new Float32Array(count);
    this.bMinZ = new Float32Array(count);
    this.bMaxZ = new Float32Array(count);
    this.bHeight = new Float32Array(count);
    this.buildingCells.clear();

    let building = 0;
    for (const tile of this.buildingTiles.values()) {
      for (let offset = 0; offset + BUILDING_STRIDE - 1 < tile.bounds.length; offset += BUILDING_STRIDE) {
        const minX = tile.originX + tile.bounds[offset];
        const maxX = tile.originX + tile.bounds[offset + 1];
        const minZ = tile.originZ + tile.bounds[offset + 2];
        const maxZ = tile.originZ + tile.bounds[offset + 3];
        this.bMinX[building] = minX;
        this.bMaxX[building] = maxX;
        this.bMinZ[building] = minZ;
        this.bMaxZ[building] = maxZ;
        this.bHeight[building] = tile.bounds[offset + 4];

        const minCellX = Math.floor((minX - this.personRadius) / BUILDING_CELL_SIZE);
        const maxCellX = Math.floor((maxX + this.personRadius) / BUILDING_CELL_SIZE);
        const minCellZ = Math.floor((minZ - this.personRadius) / BUILDING_CELL_SIZE);
        const maxCellZ = Math.floor((maxZ + this.personRadius) / BUILDING_CELL_SIZE);
        for (let cellX = minCellX; cellX <= maxCellX; cellX += 1) {
          for (let cellZ = minCellZ; cellZ <= maxCellZ; cellZ += 1) {
            const cellKey = `${cellX},${cellZ}`;
            const candidates = this.buildingCells.get(cellKey) ?? [];
            candidates.push(building);
            this.buildingCells.set(cellKey, candidates);
          }
        }
        building += 1;
      }
    }

    for (let i = 0; i < this.personCount; i += 1) this.pushOutOfBuildings(i);
  }

  private pushOutOfBuildings(index: number): void {
    let x = this.px[index];
    let z = this.pz[index];
    const radius = this.personRadius;

    // The grid limits collision work to buildings near each pedestrian.
    for (let pass = 0; pass < 3; pass += 1) {
      const cellX = Math.floor(x / BUILDING_CELL_SIZE);
      const cellZ = Math.floor(z / BUILDING_CELL_SIZE);
      const candidates = this.buildingCells.get(`${cellX},${cellZ}`) ?? [];
      let pushed = false;

      for (const building of candidates) {
        const minX = this.bMinX[building] - radius;
        const maxX = this.bMaxX[building] + radius;
        const minZ = this.bMinZ[building] - radius;
        const maxZ = this.bMaxZ[building] + radius;
        if (x <= minX || x >= maxX || z <= minZ || z >= maxZ) continue;

        const pushLeft = x - minX;
        const pushRight = maxX - x;
        const pushTop = z - minZ;
        const pushBottom = maxZ - z;
        const penetration = Math.min(pushLeft, pushRight, pushTop, pushBottom);
        if (penetration === pushLeft) x = minX;
        else if (penetration === pushRight) x = maxX;
        else if (penetration === pushTop) z = minZ;
        else z = maxZ;
        pushed = true;
      }
      if (!pushed) break;
    }

    this.px[index] = x;
    this.pz[index] = z;
  }

  private randomCoord(center: number): number {
    return center + (Math.random() * 2 - 1) * this.worldHalfSize;
  }
}

const PEDESTRIAN_COUNT = 240;

export class PedestrianSimulation {
  private readonly simulation = new WorldSimulation({
    personCount: PEDESTRIAN_COUNT,
    worldHalfSize: 1100,
    personRadius: 9,
  });
  private readonly people: THREE.InstancedMesh;
  private readonly dummy = new THREE.Object3D();
  private readonly populationElement = document.querySelector<HTMLElement>('#game-population')!;
  private readonly buildingsElement = document.querySelector<HTMLElement>('#game-buildings')!;
  private readonly phaseElement = document.querySelector<HTMLElement>('#game-phase')!;
  private readonly timeElements = [
    document.querySelector<HTMLElement>('#game-time')!,
    document.querySelector<HTMLElement>('#clock-readout')!,
  ];
  private readonly messageElement = document.querySelector<HTMLElement>('#game-message')!;
  private readonly selectedUnitElement = document.querySelector<HTMLElement>('#selected-unit')!;
  private readonly toggleButton = document.querySelector<HTMLButtonElement>('#toggle-walkers')!;
  private readonly speedButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-speed]')];
  private paused = false;
  private speed = 1;
  private elapsed = 0;
  private accumulator = 0;
  private uiTimer = 0;
  private origin = { x: 0, z: 0 };

  constructor(scene: THREE.Scene, centerX: number, centerZ: number) {
    this.people = new THREE.InstancedMesh(
      new THREE.OctahedronGeometry(12, 0),
      new THREE.MeshBasicMaterial({ color: '#10a984', depthTest: false, toneMapped: false }),
      this.simulation.personCount,
    );
    this.people.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.people.frustumCulled = false;
    this.people.renderOrder = 7;
    scene.add(this.people);

    this.toggleButton.addEventListener('click', () => {
      this.paused = !this.paused;
      this.updateUi();
    });
    document.querySelector<HTMLButtonElement>('#restart-walkers')!.addEventListener('click', () => {
      this.resetAt(this.origin.x, this.origin.z);
    });
    for (const button of this.speedButtons) {
      button.addEventListener('click', () => {
        const speed = Number(button.dataset.speed);
        if (![1, 2, 4, 8].includes(speed)) return;
        this.speed = speed;
        this.speedButtons.forEach((speedButton) => speedButton.classList.toggle('is-active', speedButton === button));
      });
    }

    this.resetAt(centerX, centerZ);
  }

  addBuildingTile(key: string, originX: number, originZ: number, localBounds: Float32Array): void {
    this.simulation.addBuildingTile(key, originX, originZ, localBounds);
    this.updateUi();
  }

  removeBuildingTile(key: string): void {
    this.simulation.removeBuildingTile(key);
    this.updateUi();
  }

  resetAt(centerX: number, centerZ: number): void {
    this.origin = { x: centerX, z: centerZ };
    this.simulation.resetAt(centerX, centerZ);
    this.elapsed = 0;
    this.accumulator = 0;
    this.paused = false;
    this.speed = 1;
    this.speedButtons.forEach((button) => button.classList.toggle('is-active', button.dataset.speed === '1'));
    this.updateInstances();
    this.updateUi();
  }

  setOrigin(x: number, z: number): void {
    if (this.origin.x === x && this.origin.z === z) return;
    this.origin = { x, z };
    this.updateInstances();
  }

  update(deltaSeconds: number): void {
    if (!this.paused) {
      this.accumulator += Math.min(Math.max(deltaSeconds, 0), 0.05) * this.speed;
      while (this.accumulator >= this.simulation.dt) {
        this.simulation.tick();
        this.accumulator -= this.simulation.dt;
        this.elapsed += this.simulation.dt;
      }
      this.updateInstances();
    }

    this.uiTimer += deltaSeconds;
    if (this.uiTimer >= 0.2) {
      this.uiTimer = 0;
      this.updateUi();
    }
  }

  private updateInstances(): void {
    for (let i = 0; i < this.simulation.personCount; i += 1) {
      this.dummy.position.set(
        this.simulation.px[i] - this.origin.x,
        9,
        this.simulation.pz[i] - this.origin.z,
      );
      this.dummy.rotation.y = Math.atan2(this.simulation.pvx[i], this.simulation.pvz[i]);
      this.dummy.scale.setScalar(1);
      this.dummy.updateMatrix();
      this.people.setMatrixAt(i, this.dummy.matrix);
    }
    this.people.count = this.simulation.personCount;
    this.people.instanceMatrix.needsUpdate = true;
  }

  private updateUi(): void {
    this.populationElement.textContent = String(this.simulation.personCount);
    this.buildingsElement.textContent = this.simulation.buildingCount.toLocaleString();
    const time = this.formatTime(this.elapsed);
    this.timeElements.forEach((element) => { element.textContent = time; });
    this.phaseElement.textContent = this.paused ? 'PAUSED' : 'WALKING';
    this.toggleButton.textContent = this.paused ? 'RESUME' : 'PAUSE';
    this.messageElement.textContent = this.paused
      ? 'Simulation paused.'
      : 'Pedestrians wander through the city and avoid building footprints.';
    this.selectedUnitElement.textContent = `${this.simulation.personCount} WALKERS`;
  }

  private formatTime(seconds: number): string {
    const wholeSeconds = Math.floor(seconds);
    return `${String(Math.floor(wholeSeconds / 60)).padStart(2, '0')}:${String(wholeSeconds % 60).padStart(2, '0')}`;
  }
}
