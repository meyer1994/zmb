import type { PerspectiveCamera } from 'three';
import { Vector3 } from 'three';
import { MapControls } from 'three/addons/controls/MapControls.js';
import { TypedEmitter } from 'tiny-typed-emitter';

export const DEFAULT_CAMERA_DISTANCE = 200;
const MIN_CAMERA_DISTANCE = 25; // Minimum distance limits maximum zoom-in.
const MAX_CAMERA_DISTANCE = 900;
const CAMERA_PITCH = (80 * Math.PI) / 180; // Degrees above the ground plane.
const DEFAULT_YAW = 0.25;

export interface CameraOptions {
  /** Closest camera-target distance in scene units (~20 m each; default 25 ≈ 500 m). Limits zooming in. */
  minZoom?: number;
  /** Farthest camera-target distance in scene units (~20 m each; default 900 ≈ 18 km). Limits zooming out. */
  maxZoom?: number;
}

export interface CameraEvents { update: (camera: CameraController) => void }

/** MapControls-backed camera with a fixed pitch and a local Three.js-space target. */
export class CameraController extends TypedEmitter<CameraEvents> {
  readonly controls: MapControls;
  private movementRight = 0;
  private movementForward = 0;
  private readonly minZoom: number;
  private readonly maxZoom: number;

  constructor(readonly camera: PerspectiveCamera, domElement: HTMLElement, opts: CameraOptions = {}) {
    super();
    this.minZoom = Number.isFinite(opts.minZoom) ? Math.max(0.1, opts.minZoom!) : MIN_CAMERA_DISTANCE;
    this.maxZoom = Number.isFinite(opts.maxZoom) ? Math.max(this.minZoom, opts.maxZoom!) : Math.max(this.minZoom, MAX_CAMERA_DISTANCE);
    this.controls = new MapControls(camera, domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = false;
    this.controls.minDistance = this.minZoom;
    this.controls.maxDistance = this.maxZoom;
    this.controls.minPolarAngle = Math.PI / 2 - CAMERA_PITCH;
    this.controls.maxPolarAngle = Math.PI / 2 - CAMERA_PITCH;
    this.controls.target.set(0, 0, 0);
    this.setCameraOffset(DEFAULT_CAMERA_DISTANCE, DEFAULT_YAW);
    this.controls.update();
    this.controls.addEventListener('change', this.handleControlsChange);
    this.controls.addEventListener('start', this.handleControlsStart);
    this.controls.addEventListener('end', this.handleControlsEnd);
  }

  get focus(): Readonly<{ x: number; z: number }> {
    return { x: this.controls.target.x, z: this.controls.target.z };
  }

  get distance(): number {
    return this.camera.position.distanceTo(this.controls.target);
  }

  get zoomOutFactor(): number {
    const range = this.maxZoom - this.minZoom;
    if (range <= 0) return 0;
    return Math.max(0, Math.min(1, (this.distance - this.minZoom) / range));
  }

  setMovement(right: number, forward: number): void {
    this.movementRight = right;
    this.movementForward = forward;
  }

  update(dt: number): void {
    if (this.movementRight || this.movementForward) this.applyKeyboardMovement(dt);
    this.controls.update();
  }

  /** Move the map focus to a local position and restore the default view. */
  focusAt(x: number, z: number, distance = DEFAULT_CAMERA_DISTANCE): void {
    this.controls.target.set(x, 0, z);
    this.setCameraOffset(distance, DEFAULT_YAW);
    this.controls.update();
    this.emit('update', this);
  }

  reset(): void {
    this.focusAt(0, 0, DEFAULT_CAMERA_DISTANCE);
  }

  zoomByStep(direction: number): void {
    this.setDistance(this.distance * Math.exp(-direction * 0.25));
  }

  private applyKeyboardMovement(dt: number): void {
    const direction = this.camera.getWorldDirection(new Vector3()).setY(0).normalize();
    const rightDirection = new Vector3(-direction.z, 0, direction.x).normalize();
    const speed = this.distance * 1.08 * dt;
    const deltaX = (rightDirection.x * this.movementRight + direction.x * this.movementForward) * speed;
    const deltaZ = (rightDirection.z * this.movementRight + direction.z * this.movementForward) * speed;
    this.controls.target.x += deltaX;
    this.controls.target.z += deltaZ;
    this.camera.position.x += deltaX;
    this.camera.position.z += deltaZ;
  }

  dispose(): void {
    this.controls.removeEventListener('change', this.handleControlsChange);
    this.controls.removeEventListener('start', this.handleControlsStart);
    this.controls.removeEventListener('end', this.handleControlsEnd);
    this.controls.domElement?.classList.remove('is-dragging');
    this.controls.dispose();
  }

  private setDistance(distance: number): void {
    const nextDistance = Math.max(this.minZoom, Math.min(this.maxZoom, distance));
    const offset = this.camera.position.clone().sub(this.controls.target).normalize().multiplyScalar(nextDistance);
    this.camera.position.copy(this.controls.target).add(offset);
    this.controls.update();
  }

  private setCameraOffset(distance: number, yaw: number): void {
    const clampedDistance = Math.max(this.minZoom, Math.min(this.maxZoom, distance));
    const horizontal = Math.cos(CAMERA_PITCH) * clampedDistance;
    this.camera.position.set(
      this.controls.target.x + Math.sin(yaw) * horizontal,
      this.controls.target.y + Math.sin(CAMERA_PITCH) * clampedDistance,
      this.controls.target.z + Math.cos(yaw) * horizontal,
    );
  }

  private readonly handleControlsChange = (): void => {
    this.emit('update', this);
  };

  private readonly handleControlsStart = (): void => {
    this.controls.domElement?.classList.add('is-dragging');
  };

  private readonly handleControlsEnd = (): void => {
    this.controls.domElement?.classList.remove('is-dragging');
  };
}
