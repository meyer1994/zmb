import * as LJS from 'littlejsengine';

const EARTH_CIRCUMFERENCE = 40075016.68557849;
const MAX_MERCATOR_LATITUDE = 85.0511287798;
export const WORLD_SCALE = 0.05;
export const WORLD_SIZE = EARTH_CIRCUMFERENCE * WORLD_SCALE;

export interface TileCoordinate { x: number; y: number; z: number }
export interface WorldCoordinate { x: number; y: number }

/** Damped MapLibre-style camera state in normalized Web Mercator world coordinates. */
export class CameraController {
  private target: WorldCoordinate = { x: 0.5, y: 0.5 };
  private desiredTarget: WorldCoordinate = { x: 0.5, y: 0.5 };
  private distance = 55;
  private desiredDistance = 55;
  private yaw = 0.25;
  private desiredYaw = 0.25;
  private pitch = 0.68;
  private desiredPitch = 0.68;

  get worldCenter(): Readonly<WorldCoordinate> { return this.desiredTarget; }
  get cameraDistance(): number { return this.desiredDistance; }

  setCenter(lng: number, lat: number): void {
    this.desiredTarget = CameraController.project(lng, lat);
  }

  setDistance(distance: number): void {
    this.desiredDistance = LJS.clamp(distance, 3, 900);
  }

  resetView(): void {
    this.desiredYaw = 0.25;
    this.desiredPitch = 0.68;
    this.setDistance(55);
  }

  /** Convert normalized Mercator world coordinates to canonical XYZ tile indices. */
  worldToTile(zoom: number, world = this.desiredTarget): TileCoordinate {
    const z = Math.max(0, Math.floor(zoom));
    const count = 2 ** z;
    return {
      x: Math.floor(world.x * count), // deliberately unwrapped for continuous world copies
      y: LJS.clamp(Math.floor(world.y * count), 0, count - 1),
      z,
    };
  }

  tileSpan(zoom: number): number {
    return WORLD_SIZE / (2 ** zoom);
  }

  tilePosition(tile: TileCoordinate): LJS.Vector3 {
    const count = 2 ** tile.z;
    return LJS.vec3(
      (tile.x / count - this.target.x) * WORLD_SIZE,
      0,
      (tile.y / count - this.target.y) * WORLD_SIZE,
    );
  }

  coordinates(): { lng: number; lat: number } {
    const lng = ((this.desiredTarget.x * 360 + 180) % 360 + 360) % 360 - 180;
    const y = LJS.clamp(this.desiredTarget.y, 0, 1);
    const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI;
    return { lng, lat };
  }

  update(dt = LJS.timeDelta || 1 / 60): void {
    this.handleInput(dt);
    const panAlpha = 1 - Math.exp(-14 * dt);
    const orbitAlpha = 1 - Math.exp(-16 * dt);
    const zoomAlpha = 1 - Math.exp(-14 * dt);
    this.target.x += (this.desiredTarget.x - this.target.x) * panAlpha;
    this.target.y += (this.desiredTarget.y - this.target.y) * panAlpha;
    this.yaw += (this.desiredYaw - this.yaw) * orbitAlpha;
    this.pitch += (this.desiredPitch - this.pitch) * orbitAlpha;
    this.distance += (this.desiredDistance - this.distance) * zoomAlpha;

    LJS.render3D.camera.orbit(LJS.vec3(), this.distance, this.yaw, this.pitch);
    LJS.render3D.camera.far = Math.max(5000, this.distance * 30);
    LJS.render3D.fogStart = this.distance * 5;
    LJS.render3D.fogEnd = this.distance * 24;
  }

  handleInput(dt = LJS.timeDelta || 1 / 60): void {
    let wheel = LJS.mouseWheel;
    if (LJS.keyIsDown('Equal') || LJS.keyIsDown('NumpadAdd')) wheel += 0.25;
    if (LJS.keyIsDown('Minus') || LJS.keyIsDown('NumpadSubtract')) wheel -= 0.25;
    if (wheel) this.setDistance(this.desiredDistance * Math.exp(-wheel * 0.14));

    const orbiting = LJS.mouseIsDown(2) || LJS.mouseIsDown(1)
      || (LJS.mouseIsDown(0) && (LJS.keyIsDown('ShiftLeft') || LJS.keyIsDown('ShiftRight')));
    if (orbiting) {
      this.desiredYaw -= LJS.mouseDeltaScreen.x * 0.0065;
      this.desiredPitch = LJS.clamp(this.desiredPitch + LJS.mouseDeltaScreen.y * 0.0065, 0.15, Math.PI * 0.44);
    } else if (LJS.mouseIsDown(0)) {
      const pitchFactor = Math.max(0.35, Math.sin(this.desiredPitch));
      const speed = (this.desiredDistance * 0.0024) / pitchFactor;
      const rightX = Math.cos(this.desiredYaw);
      const rightZ = -Math.sin(this.desiredYaw);
      const forwardX = -Math.sin(this.desiredYaw);
      const forwardZ = -Math.cos(this.desiredYaw);
      const moveRight = -LJS.mouseDeltaScreen.x * speed;
      const moveForward = LJS.mouseDeltaScreen.y * speed;
      this.desiredTarget.x += (rightX * moveRight + forwardX * moveForward) / WORLD_SIZE;
      this.desiredTarget.y = LJS.clamp(
        this.desiredTarget.y + (rightZ * moveRight + forwardZ * moveForward) / WORLD_SIZE, 0, 1,
      );
    }

    const rightX = Math.cos(this.desiredYaw);
    const rightZ = -Math.sin(this.desiredYaw);
    const forwardX = -Math.sin(this.desiredYaw);
    const forwardZ = -Math.cos(this.desiredYaw);
    let right = 0;
    let forward = 0;
    if (LJS.keyIsDown('KeyD') || LJS.keyIsDown('ArrowRight')) right += 1;
    if (LJS.keyIsDown('KeyA') || LJS.keyIsDown('ArrowLeft')) right -= 1;
    if (LJS.keyIsDown('KeyW') || LJS.keyIsDown('ArrowUp')) forward += 1;
    if (LJS.keyIsDown('KeyS') || LJS.keyIsDown('ArrowDown')) forward -= 1;
    if (right || forward) {
      const speed = this.desiredDistance * 0.018 * dt * 60;
      this.desiredTarget.x += (rightX * right + forwardX * forward) * speed / WORLD_SIZE;
      this.desiredTarget.y = LJS.clamp(
        this.desiredTarget.y + (rightZ * right + forwardZ * forward) * speed / WORLD_SIZE, 0, 1,
      );
    }

    if (LJS.keyWasPressed('KeyR')) this.resetView();
  }

  static project(lng: number, lat: number): WorldCoordinate {
    const latitude = LJS.clamp(lat, -MAX_MERCATOR_LATITUDE, MAX_MERCATOR_LATITUDE);
    const radians = latitude * Math.PI / 180;
    return {
      x: (lng + 180) / 360,
      y: (1 - Math.asinh(Math.tan(radians)) / Math.PI) / 2,
    };
  }
}
