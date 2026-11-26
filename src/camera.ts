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
export interface CameraControllerEvents {
  'update:xyz': (tile: TileCoordinate) => void;
  'update:lnglat': (position: CameraLngLat) => void;
  update: (camera: CameraController) => void;
}
interface DragState {
  pointerId: number;
  mode: 'pan' | 'orbit';
  x: number;
  y: number;
  groundPoint: THREE.Vector3 | null;
}

/** Damped, typed-event camera controls and normalized Web Mercator transforms. */
export class CameraController extends TypedEmitter<CameraControllerEvents> {
  private readonly raycaster = new THREE.Raycaster();
  private readonly pointer = new THREE.Vector2();
  private readonly groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private readonly keys = new Set<string>();
  private drag: DragState | null = null;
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

  constructor(readonly camera: THREE.PerspectiveCamera, private readonly canvas: HTMLCanvasElement) {
    super();
    this.bindInput();
  }

  get worldCenter(): Readonly<WorldCoordinate> { return this.desiredTarget; }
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

  coordinates(): { lng: number; lat: number } {
    const lng = ((this.desiredTarget.x * 360 + 180) % 360 + 360) % 360 - 180;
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
    this.updateKeyboard(dt);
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

  private screenToGround(clientX: number, clientY: number): THREE.Vector3 | null {
    const rect = this.canvas.getBoundingClientRect();
    this.pointer.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.camera.updateMatrixWorld(true);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    return this.raycaster.ray.intersectPlane(this.groundPlane, new THREE.Vector3());
  }

  private updateKeyboard(dt: number): void {
    const right = Number(this.keys.has('d') || this.keys.has('arrowright')) - Number(this.keys.has('a') || this.keys.has('arrowleft'));
    const forward = Number(this.keys.has('w') || this.keys.has('arrowup')) - Number(this.keys.has('s') || this.keys.has('arrowdown'));
    if (!right && !forward) return;
    const cosYaw = Math.cos(this.desiredYaw);
    const sinYaw = Math.sin(this.desiredYaw);
    const speed = this.desiredDistance * 1.08 * dt / WORLD_SIZE;
    this.desiredTarget.x += speed * (cosYaw * right - sinYaw * forward);
    this.desiredTarget.y = THREE.MathUtils.clamp(
      this.desiredTarget.y + speed * (-sinYaw * right - cosYaw * forward), 0, 1,
    );
  }

  private bindInput(): void {
    this.canvas.addEventListener('contextmenu', (event) => event.preventDefault());
    this.canvas.addEventListener('pointerdown', (event) => {
      const orbit = event.button === 1 || event.button === 2 || (event.button === 0 && event.shiftKey);
      this.drag = {
        pointerId: event.pointerId,
        mode: orbit ? 'orbit' : 'pan',
        x: event.clientX,
        y: event.clientY,
        groundPoint: orbit ? null : this.screenToGround(event.clientX, event.clientY),
      };
      this.canvas.setPointerCapture(event.pointerId);
      this.canvas.classList.toggle('is-orbiting', orbit);
      this.canvas.classList.toggle('is-dragging', !orbit);
    });
    this.canvas.addEventListener('pointermove', (event) => {
      if (!this.drag || this.drag.pointerId !== event.pointerId) return;
      const dx = event.clientX - this.drag.x;
      const dy = event.clientY - this.drag.y;
      this.drag.x = event.clientX;
      this.drag.y = event.clientY;
      if (this.drag.mode === 'orbit') {
        this.desiredYaw -= dx * 0.0065;
        this.desiredPitch = THREE.MathUtils.clamp(this.desiredPitch + dy * 0.0065, 0.15, Math.PI * 0.44);
        return;
      }
      const point = this.screenToGround(event.clientX, event.clientY);
      if (point && this.drag.groundPoint) {
        this.desiredTarget.x += (this.drag.groundPoint.x - point.x) / WORLD_SIZE;
        this.desiredTarget.y = THREE.MathUtils.clamp(
          this.desiredTarget.y + (this.drag.groundPoint.z - point.z) / WORLD_SIZE, 0, 1,
        );
      }
      this.drag.groundPoint = point;
    });
    const stopDragging = (event: PointerEvent): void => {
      if (!this.drag || this.drag.pointerId !== event.pointerId) return;
      this.drag = null;
      this.canvas.classList.remove('is-dragging', 'is-orbiting');
    };
    this.canvas.addEventListener('pointerup', stopDragging);
    this.canvas.addEventListener('pointercancel', stopDragging);
    this.canvas.addEventListener('wheel', (event) => {
      event.preventDefault();
      this.setDistance(this.desiredDistance * Math.exp(event.deltaY * 0.001));
    }, { passive: false });

    window.addEventListener('keydown', (event) => {
      if (event.target instanceof HTMLElement && ['INPUT', 'TEXTAREA'].includes(event.target.tagName)) return;
      const key = event.key.toLowerCase();
      if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(key)) {
        event.preventDefault();
        this.keys.add(key);
      }
      if (event.key === '+' || event.key === '=') this.setDistance(this.desiredDistance * Math.exp(-0.25));
      if (event.key === '-' || event.key === '_') this.setDistance(this.desiredDistance * Math.exp(0.25));
      if (key === 'r') this.resetView();
    });
    window.addEventListener('keyup', (event) => this.keys.delete(event.key.toLowerCase()));
    window.addEventListener('blur', () => this.keys.clear());
  }

  static project(lng: number, lat: number): WorldCoordinate {
    const latitude = THREE.MathUtils.clamp(lat, -MAX_MERCATOR_LATITUDE, MAX_MERCATOR_LATITUDE);
    const radians = THREE.MathUtils.degToRad(latitude);
    return { x: (lng + 180) / 360, y: (1 - Math.asinh(Math.tan(radians)) / Math.PI) / 2 };
  }
}
