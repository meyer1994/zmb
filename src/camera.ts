import * as THREE from 'three';
import { TypedEmitter } from 'tiny-typed-emitter';

export const DEFAULT_CAMERA_DISTANCE = 200;
const CAMERA_PITCH = 1.0;
const MIN_CAMERA_DISTANCE = 3;
const MAX_CAMERA_DISTANCE = 900;

/** Game-space camera focus and orbit distance; x/z lie on the map plane, y controls zoom. */
export interface CameraPosition { x: number; y: number; z: number }
export interface CameraEvents { update: (camera: CameraController) => void }

/** Camera pose and input smoothing, independent of map projection and tile addressing. */
export class CameraController extends TypedEmitter<CameraEvents> {
  private currentPosition: CameraPosition = { x: 0, y: DEFAULT_CAMERA_DISTANCE, z: 0 };
  private targetPosition: CameraPosition = { x: 0, y: DEFAULT_CAMERA_DISTANCE, z: 0 };
  private yaw = 0.25;
  private desiredYaw = 0.25;

  /** The Three.js perspective camera whose local pose is driven by this controller. */
  constructor(readonly camera: THREE.PerspectiveCamera) {
    super();
  }

  /** Current smoothed game-space position. */
  get position(): Readonly<CameraPosition> { return this.currentPosition; }
  /** Requested game-space position; used by utilities to load data ahead of camera easing. */
  get desiredPosition(): Readonly<CameraPosition> { return this.targetPosition; }

  setPosition(position: CameraPosition): void {
    this.targetPosition = {
      x: position.x,
      y: THREE.MathUtils.clamp(position.y, MIN_CAMERA_DISTANCE, MAX_CAMERA_DISTANCE),
      z: position.z,
    };
  }

  setDistance(distance: number): void {
    this.targetPosition.y = THREE.MathUtils.clamp(distance, MIN_CAMERA_DISTANCE, MAX_CAMERA_DISTANCE);
  }

  reset(): void {
    this.desiredYaw = 0.25;
    this.setDistance(DEFAULT_CAMERA_DISTANCE);
  }

  /** Pan by a local ground-plane delta in Three.js scene units. */
  pan(deltaX: number, deltaZ: number): void {
    this.targetPosition.x += deltaX;
    this.targetPosition.z += deltaZ;
  }

  /** Orbit horizontally; camera pitch is fixed. */
  orbit(deltaX: number): void {
    this.desiredYaw -= deltaX * 0.0065;
  }

  zoom(deltaY: number): void {
    this.setDistance(this.targetPosition.y * Math.exp(deltaY * 0.001));
  }

  zoomByStep(direction: number): void {
    this.setDistance(this.targetPosition.y * Math.exp(-direction * 0.25));
  }

  move(right: number, forward: number, dt: number): void {
    if (!right && !forward) return;
    const cosYaw = Math.cos(this.desiredYaw);
    const sinYaw = Math.sin(this.desiredYaw);
    const speed = this.targetPosition.y * 1.08 * dt;
    this.targetPosition.x += speed * (cosYaw * right - sinYaw * forward);
    this.targetPosition.z += speed * (-sinYaw * right - cosYaw * forward);
  }

  resize(width: number, height: number): void {
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  update(dt: number): void {
    const previousPosition = this.camera.position.clone();
    const previousFocus = { x: this.currentPosition.x, z: this.currentPosition.z };
    const previousDistance = this.currentPosition.y;
    const previousYaw = this.yaw;
    const positionDamping = 1 - Math.exp(-14 * dt);

    this.currentPosition.x += (this.targetPosition.x - this.currentPosition.x) * positionDamping;
    this.currentPosition.y += (this.targetPosition.y - this.currentPosition.y) * positionDamping;
    this.currentPosition.z += (this.targetPosition.z - this.currentPosition.z) * positionDamping;
    this.yaw += (this.desiredYaw - this.yaw) * (1 - Math.exp(-16 * dt));

    const horizontal = Math.cos(CAMERA_PITCH) * this.currentPosition.y;
    this.camera.position.set(
      Math.sin(this.yaw) * horizontal,
      Math.sin(CAMERA_PITCH) * this.currentPosition.y,
      Math.cos(this.yaw) * horizontal,
    );
    this.camera.lookAt(0, 0, 0);
    this.camera.far = Math.max(5000, this.currentPosition.y * 30);
    this.camera.updateProjectionMatrix();

    const focusChanged = this.currentPosition.x !== previousFocus.x || this.currentPosition.z !== previousFocus.z;
    const positionChanged = this.camera.position.distanceToSquared(previousPosition) > 1e-12;
    const zoomChanged = this.currentPosition.y !== previousDistance;
    const orientationChanged = this.yaw !== previousYaw;
    if (focusChanged || positionChanged || zoomChanged || orientationChanged) this.emit('update', this);
  }
}
