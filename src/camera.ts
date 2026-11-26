import * as THREE from 'three';
import { TypedEmitter } from 'tiny-typed-emitter';

const MAX_MERCATOR_LATITUDE = 85.0511287798;
const EARTH_CIRCUMFERENCE = 40075016.68557849;
export const WORLD_SCALE = 0.05;
export const DEFAULT_CAMERA_DISTANCE = 200;
export const WORLD_SIZE = EARTH_CIRCUMFERENCE * WORLD_SCALE;

export interface TileCoordinate { x: number; y: number; z: number }
export interface WorldCoordinate { x: number; y: number }
export interface CameraLngLat { lng: number; lat: number }
export interface CameraEvents {
  'update:xyz': (tile: TileCoordinate) => void;
  'update:lnglat': (position: CameraLngLat) => void;
  update: (camera: CameraController) => void;
}

/** Camera state, damping, and normalized Web Mercator coordinate transforms. */
export class CameraController extends TypedEmitter<CameraEvents> {
  private target: WorldCoordinate = { x: 0.5, y: 0.5 };
  private desiredTarget: WorldCoordinate = { x: 0.5, y: 0.5 };
  private distance = DEFAULT_CAMERA_DISTANCE;
  private desiredDistance = DEFAULT_CAMERA_DISTANCE;
  private yaw = 0.25;
  private desiredYaw = 0.25;
  private pitch = 0.68;
  private desiredPitch = 0.68;
  private minTileZoom = 13;
  private maxTileZoom = 14;
  private tileZoom = 14;

  constructor(readonly camera: THREE.PerspectiveCamera) {
    super();
  }

  get worldCenter(): Readonly<WorldCoordinate> { return this.desiredTarget; }
  get renderedWorldCenter(): Readonly<WorldCoordinate> { return this.target; }
  get cameraDistance(): number { return this.desiredDistance; }
  get tileZoomLevel(): number { return this.tileZoom; }

  setCenter(lng: number, lat: number): void {
    this.desiredTarget = CameraController.project(lng, lat);
  }

  setDistance(distance: number): void {
    this.desiredDistance = THREE.MathUtils.clamp(distance, 3, 900);
  }

  setTileZoomRange(minZoom: number, maxZoom: number): void {
    this.minTileZoom = Math.max(0, Math.floor(minZoom));
    this.maxTileZoom = Math.max(this.minTileZoom, Math.floor(maxZoom));
    this.tileZoom = THREE.MathUtils.clamp(this.tileZoom, this.minTileZoom, this.maxTileZoom);
    this.updateTileZoom();
    this.emit('update:xyz', this.worldToTile(this.tileZoom));
  }

  resetView(): void {
    this.desiredYaw = 0.25;
    this.desiredPitch = 0.68;
    this.setDistance(DEFAULT_CAMERA_DISTANCE);
  }

  /** Pan by a local ground-plane delta in Three.js scene units. */
  panByGroundDelta(deltaX: number, deltaZ: number): void {
    this.desiredTarget.x += deltaX / WORLD_SIZE;
    this.desiredTarget.y = THREE.MathUtils.clamp(this.desiredTarget.y + deltaZ / WORLD_SIZE, 0, 1);
  }

  orbitByPixels(deltaX: number, deltaY: number): void {
    this.desiredYaw -= deltaX * 0.0065;
    this.desiredPitch = THREE.MathUtils.clamp(this.desiredPitch + deltaY * 0.0065, 0.15, Math.PI * 0.44);
  }

  zoomByWheel(deltaY: number): void {
    this.setDistance(this.desiredDistance * Math.exp(deltaY * 0.001));
  }

  zoomByStep(direction: number): void {
    this.setDistance(this.desiredDistance * Math.exp(-direction * 0.25));
  }

  moveByKeys(right: number, forward: number, dt: number): void {
    if (!right && !forward) return;
    const cosYaw = Math.cos(this.desiredYaw);
    const sinYaw = Math.sin(this.desiredYaw);
    const speed = this.desiredDistance * 1.08 * dt / WORLD_SIZE;
    this.desiredTarget.x += speed * (cosYaw * right - sinYaw * forward);
    this.desiredTarget.y = THREE.MathUtils.clamp(
      this.desiredTarget.y + speed * (-sinYaw * right - cosYaw * forward), 0, 1,
    );
  }

  worldToTile(zoom: number, world = this.desiredTarget): TileCoordinate {
    const z = Math.max(0, Math.floor(zoom));
    const count = 2 ** z;
    return {
      x: Math.floor(world.x * count),
      y: THREE.MathUtils.clamp(Math.floor(world.y * count), 0, count - 1),
      z,
    };
  }

  private updateTileZoom(): void {
    const visibleSpan = 2 * this.desiredDistance * Math.tan(this.camera.fov * Math.PI / 360);
    while (this.tileZoom > this.minTileZoom && visibleSpan > this.tileSpan(this.tileZoom) * 2.8) this.tileZoom -= 1;
    while (this.tileZoom < this.maxTileZoom && visibleSpan < this.tileSpan(this.tileZoom + 1) * 1.15) this.tileZoom += 1;
    this.tileZoom = THREE.MathUtils.clamp(this.tileZoom, this.minTileZoom, this.maxTileZoom);
  }

  tileSpan(zoom: number): number { return WORLD_SIZE / (2 ** zoom); }

  tilePosition(tile: TileCoordinate): THREE.Vector3 {
    const count = 2 ** tile.z;
    return new THREE.Vector3(
      (tile.x / count - this.target.x) * WORLD_SIZE,
      0,
      (tile.y / count - this.target.y) * WORLD_SIZE,
    );
  }

  coordinates(): CameraLngLat {
    const lng = ((this.desiredTarget.x * 360) % 360 + 360) % 360 - 180;
    const y = THREE.MathUtils.clamp(this.desiredTarget.y, 0, 1);
    const lat = THREE.MathUtils.radToDeg(Math.atan(Math.sinh(Math.PI * (1 - 2 * y))));
    return { lng, lat };
  }

  resize(width: number, height: number): void {
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  update(dt: number): void {
    const previousTileZoom = this.tileZoom;
    this.updateTileZoom();
    const previousCenter = { ...this.target };
    const previousPosition = this.camera.position.clone();
    const previousDistance = this.distance;
    const previousYaw = this.yaw;
    const previousPitch = this.pitch;
    this.target.x += (this.desiredTarget.x - this.target.x) * (1 - Math.exp(-14 * dt));
    this.target.y += (this.desiredTarget.y - this.target.y) * (1 - Math.exp(-14 * dt));
    this.yaw += (this.desiredYaw - this.yaw) * (1 - Math.exp(-16 * dt));
    this.pitch += (this.desiredPitch - this.pitch) * (1 - Math.exp(-16 * dt));
    this.distance += (this.desiredDistance - this.distance) * (1 - Math.exp(-14 * dt));

    const horizontal = Math.cos(this.pitch) * this.distance;
    this.camera.position.set(
      Math.sin(this.yaw) * horizontal,
      Math.sin(this.pitch) * this.distance,
      Math.cos(this.yaw) * horizontal,
    );
    this.camera.lookAt(0, 0, 0);
    this.camera.far = Math.max(5000, this.distance * 30);
    this.camera.updateProjectionMatrix();

    const centerChanged = this.target.x !== previousCenter.x || this.target.y !== previousCenter.y;
    const positionChanged = this.camera.position.distanceToSquared(previousPosition) > 1e-12;
    const zoomChanged = this.distance !== previousDistance;
    const orientationChanged = this.yaw !== previousYaw || this.pitch !== previousPitch;
    const tileZoomChanged = this.tileZoom !== previousTileZoom;
    if (centerChanged || positionChanged || zoomChanged || orientationChanged || tileZoomChanged) {
      this.emit('update:xyz', this.worldToTile(this.tileZoom));
      this.emit('update:lnglat', this.coordinates());
      this.emit('update', this);
    }
  }

  static project(lng: number, lat: number): WorldCoordinate {
    const latitude = THREE.MathUtils.clamp(lat, -MAX_MERCATOR_LATITUDE, MAX_MERCATOR_LATITUDE);
    const radians = THREE.MathUtils.degToRad(latitude);
    return { x: (lng + 180) / 360, y: (1 - Math.asinh(Math.tan(radians)) / Math.PI) / 2 };
  }
}
