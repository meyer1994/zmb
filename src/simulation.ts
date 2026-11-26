import * as THREE from 'three';
import { WORLD_SIZE, type WorldCoordinate } from './camera.ts';
import type { LoadedTile } from './tiles.ts';

const DEFAULT_DOT_COUNT = 1000;
const COLLISION_CELL_SIZE = 24;
const DOT_RADIUS = 0.22;
const DOT_SPEED_MIN = 0.3;
const DOT_SPEED_MAX = 0.75;
const WANDER_RADIUS = 220;

interface BuildingObstacle {
  rings: Float32Array[];
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  cells: string[];
}
interface Point { x: number; z: number }

/** 1,000 wandering ground dots with streamed building-footprint collisions. */
export class Simulation {
  readonly count: number;
  private readonly dots: THREE.InstancedMesh;
  private readonly glows: THREE.InstancedMesh;
  private readonly dummy = new THREE.Object3D();
  private readonly glowDummy = new THREE.Object3D();
  private readonly positions: Float32Array;
  private readonly headings: Float32Array;
  private readonly speeds: Float32Array;
  private readonly turnTimers: Float32Array;
  private readonly obstacles = new Map<number, BuildingObstacle>();
  private readonly obstaclesByTile = new Map<string, number[]>();
  private readonly spatialGrid = new Map<string, Set<number>>();
  private nextObstacleId = 1;
  private centerX = 0;
  private centerZ = 0;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly camera: { renderedWorldCenter: Readonly<WorldCoordinate> },
    count = DEFAULT_DOT_COUNT,
  ) {
    this.count = count;
    this.positions = new Float32Array(count * 2);
    this.headings = new Float32Array(count);
    this.speeds = new Float32Array(count);
    this.turnTimers = new Float32Array(count);
    const dotMaterial = new THREE.MeshStandardMaterial({
      color: '#ffad8f',
      emissive: '#ff5938',
      emissiveIntensity: 0.75,
      roughness: 0.8,
      toneMapped: false,
    });
    this.dots = new THREE.InstancedMesh(new THREE.SphereGeometry(DOT_RADIUS, 7, 5), dotMaterial, count);
    this.dots.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.dots.frustumCulled = false;

    const glowGeometry = new THREE.PlaneGeometry(1, 1);
    glowGeometry.rotateX(-Math.PI / 2);
    const glowMaterial = new THREE.MeshBasicMaterial({
      map: Simulation.makeGlowTexture(),
      color: '#ff694e',
      transparent: true,
      opacity: 0.8,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    this.glows = new THREE.InstancedMesh(glowGeometry, glowMaterial, count);
    this.glows.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.glows.frustumCulled = false;
    this.glows.renderOrder = 1;
    this.scene.add(this.glows, this.dots);
    this.setCenter(this.camera.renderedWorldCenter.x, this.camera.renderedWorldCenter.y);
  }

  /** Recenter and respawn the crowd when jumping to another city. */
  setCenter(worldX: number, worldY: number): void {
    this.centerX = worldX * WORLD_SIZE;
    this.centerZ = worldY * WORLD_SIZE;
    for (let i = 0; i < this.count; i += 1) {
      const angle = Math.random() * Math.PI * 2;
      const radius = Math.sqrt(Math.random()) * WANDER_RADIUS;
      this.positions[i * 2] = this.centerX + Math.cos(angle) * radius;
      this.positions[i * 2 + 1] = this.centerZ + Math.sin(angle) * radius;
      this.headings[i] = Math.random() * Math.PI * 2;
      this.speeds[i] = DOT_SPEED_MIN + Math.random() * (DOT_SPEED_MAX - DOT_SPEED_MIN);
      this.turnTimers[i] = Math.random() * 2;
    }
    this.updateInstances();
  }

  setTiles(tiles: readonly LoadedTile[]): void {
    const visibleKeys = new Set(tiles.map((tile) => tile.key));
    for (const tile of tiles) {
      if (!this.obstaclesByTile.has(tile.key)) this.addTile(tile);
    }
    for (const key of [...this.obstaclesByTile.keys()]) {
      if (!visibleKeys.has(key)) this.removeTile(key);
    }
  }

  addTile(tile: LoadedTile): void {
    this.removeTile(tile.key);
    const count = 2 ** tile.z;
    const originX = (tile.x / count) * WORLD_SIZE;
    const originZ = (tile.y / count) * WORLD_SIZE;
    const ids: number[] = [];

    for (const localRings of tile.data.buildings.footprints) {
      if (!localRings.length || localRings[0].length < 6) continue;
      const rings = localRings.map((localRing) => {
        const globalRing = new Float32Array(localRing.length);
        for (let i = 0; i + 1 < localRing.length; i += 2) {
          globalRing[i] = originX + localRing[i];
          globalRing[i + 1] = originZ + localRing[i + 1];
        }
        return globalRing;
      });
      const outer = rings[0];
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (let i = 0; i + 1 < outer.length; i += 2) {
        minX = Math.min(minX, outer[i]);
        maxX = Math.max(maxX, outer[i]);
        minZ = Math.min(minZ, outer[i + 1]);
        maxZ = Math.max(maxZ, outer[i + 1]);
      }
      const obstacle: BuildingObstacle = { rings, minX, maxX, minZ, maxZ, cells: [] };
      const id = this.nextObstacleId++;
      this.obstacles.set(id, obstacle);
      ids.push(id);
      this.indexObstacle(id, obstacle);
    }
    this.obstaclesByTile.set(tile.key, ids);
  }

  removeTile(key: string): void {
    const ids = this.obstaclesByTile.get(key);
    if (!ids) return;
    for (const id of ids) {
      const obstacle = this.obstacles.get(id);
      if (!obstacle) continue;
      for (const cell of obstacle.cells) {
        const bucket = this.spatialGrid.get(cell);
        bucket?.delete(id);
        if (bucket?.size === 0) this.spatialGrid.delete(cell);
      }
      this.obstacles.delete(id);
    }
    this.obstaclesByTile.delete(key);
  }

  update(dt: number): void {
    const step = Math.min(Math.max(dt, 0), 0.05);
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

      const resolved = this.resolveCollisions(nextX, nextZ);
      if (resolved.collided) {
        this.headings[i] += Math.PI * (0.55 + Math.random() * 0.4);
        this.turnTimers[i] = 0.25 + Math.random() * 0.5;
      }
      this.positions[p] = resolved.x;
      this.positions[p + 1] = resolved.z;
    }
    this.updateInstances();
  }

  private indexObstacle(id: number, obstacle: BuildingObstacle): void {
    const minCellX = Math.floor((obstacle.minX - DOT_RADIUS) / COLLISION_CELL_SIZE);
    const maxCellX = Math.floor((obstacle.maxX + DOT_RADIUS) / COLLISION_CELL_SIZE);
    const minCellZ = Math.floor((obstacle.minZ - DOT_RADIUS) / COLLISION_CELL_SIZE);
    const maxCellZ = Math.floor((obstacle.maxZ + DOT_RADIUS) / COLLISION_CELL_SIZE);
    for (let x = minCellX; x <= maxCellX; x += 1) {
      for (let z = minCellZ; z <= maxCellZ; z += 1) {
        const key = this.cellKey(x, z);
        const bucket = this.spatialGrid.get(key) ?? new Set<number>();
        bucket.add(id);
        this.spatialGrid.set(key, bucket);
        obstacle.cells.push(key);
      }
    }
  }

  private resolveCollisions(x: number, z: number): { x: number; z: number; collided: boolean } {
    let resolvedX = x;
    let resolvedZ = z;
    let collided = false;

    // Recheck after each push in case the dot is in overlapping footprints.
    for (let pass = 0; pass < 3; pass += 1) {
      const cellX = Math.floor(resolvedX / COLLISION_CELL_SIZE);
      const cellZ = Math.floor(resolvedZ / COLLISION_CELL_SIZE);
      const candidates = this.spatialGrid.get(this.cellKey(cellX, cellZ));
      if (!candidates) break;
      let pushed = false;

      for (const id of candidates) {
        const obstacle = this.obstacles.get(id);
        if (!obstacle || resolvedX < obstacle.minX - DOT_RADIUS || resolvedX > obstacle.maxX + DOT_RADIUS
          || resolvedZ < obstacle.minZ - DOT_RADIUS || resolvedZ > obstacle.maxZ + DOT_RADIUS) continue;
        const outerContains = this.pointInRing(resolvedX, resolvedZ, obstacle.rings[0]);
        const insideHole = obstacle.rings.slice(1).some((ring) => this.pointInRing(resolvedX, resolvedZ, ring));
        const insideSolid = outerContains && !insideHole;
        const nearest = this.nearestBoundaryPoint(resolvedX, resolvedZ, obstacle.rings);
        if (!nearest || (!insideSolid && nearest.distance >= DOT_RADIUS)) continue;

        let dx = resolvedX - nearest.x;
        let dz = resolvedZ - nearest.z;
        let distance = Math.hypot(dx, dz);
        if (distance < 1e-5) {
          const angle = Math.random() * Math.PI * 2;
          dx = Math.cos(angle);
          dz = Math.sin(angle);
          distance = 1;
        }
        const direction = insideSolid ? -1 : 1;
        const pushDistance = insideSolid ? distance + DOT_RADIUS : DOT_RADIUS - distance;
        resolvedX += (dx / distance) * direction * pushDistance;
        resolvedZ += (dz / distance) * direction * pushDistance;
        collided = true;
        pushed = true;
        break;
      }
      if (!pushed) break;
    }
    return { x: resolvedX, z: resolvedZ, collided };
  }

  private pointInRing(x: number, z: number, ring: Float32Array): boolean {
    let inside = false;
    const count = ring.length / 2;
    for (let i = 0, j = count - 1; i < count; j = i, i += 1) {
      const xi = ring[i * 2];
      const zi = ring[i * 2 + 1];
      const xj = ring[j * 2];
      const zj = ring[j * 2 + 1];
      if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
    }
    return inside;
  }

  private nearestBoundaryPoint(x: number, z: number, rings: Float32Array[]): { x: number; z: number; distance: number } | null {
    let nearest: { x: number; z: number; distance: number } | null = null;
    for (const ring of rings) {
      const count = ring.length / 2;
      for (let i = 0; i < count; i += 1) {
        const next = (i + 1) % count;
        const ax = ring[i * 2];
        const az = ring[i * 2 + 1];
        const bx = ring[next * 2];
        const bz = ring[next * 2 + 1];
        const dx = bx - ax;
        const dz = bz - az;
        const lengthSquared = dx * dx + dz * dz;
        const t = lengthSquared ? THREE.MathUtils.clamp(((x - ax) * dx + (z - az) * dz) / lengthSquared, 0, 1) : 0;
        const px = ax + dx * t;
        const pz = az + dz * t;
        const distance = Math.hypot(x - px, z - pz);
        if (!nearest || distance < nearest.distance) nearest = { x: px, z: pz, distance };
      }
    }
    return nearest;
  }

  private cellKey(x: number, z: number): string { return `${x},${z}`; }

  private updateInstances(): void {
    const center = this.camera.renderedWorldCenter;
    const originX = center.x * WORLD_SIZE;
    const originZ = center.y * WORLD_SIZE;
    for (let i = 0; i < this.count; i += 1) {
      const x = this.positions[i * 2] - originX;
      const z = this.positions[i * 2 + 1] - originZ;
      this.dummy.position.set(x, DOT_RADIUS, z);
      this.dummy.rotation.y = this.headings[i];
      this.dummy.scale.setScalar(1);
      this.dummy.updateMatrix();
      this.dots.setMatrixAt(i, this.dummy.matrix);

      this.glowDummy.position.set(x, 0.035, z);
      this.glowDummy.rotation.set(0, 0, 0);
      this.glowDummy.scale.set(2.4, 1, 2.4);
      this.glowDummy.updateMatrix();
      this.glows.setMatrixAt(i, this.glowDummy.matrix);
    }
    this.dots.instanceMatrix.needsUpdate = true;
    this.glows.instanceMatrix.needsUpdate = true;
  }

  private static makeGlowTexture(): THREE.CanvasTexture {
    const resolution = 64;
    const canvas = document.createElement('canvas');
    canvas.width = resolution;
    canvas.height = resolution;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not create dot glow texture');
    const gradient = context.createRadialGradient(32, 32, 0, 32, 32, 32);
    gradient.addColorStop(0, 'rgba(255, 170, 130, 0.65)');
    gradient.addColorStop(0.3, 'rgba(255, 110, 75, 0.28)');
    gradient.addColorStop(1, 'rgba(255, 80, 50, 0)');
    context.fillStyle = gradient;
    context.fillRect(0, 0, resolution, resolution);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    return texture;
  }
}
