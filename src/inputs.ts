import * as THREE from 'three';
import { TypedEmitter } from 'tiny-typed-emitter';

export interface CameraInputEvents {
  'input:pan': (delta: { x: number; z: number }) => void;
  'input:orbit': (deltaX: number, deltaY: number) => void;
  'input:zoom': (wheelDelta: number) => void;
  'input:zoomStep': (direction: number) => void;
  'input:move': (right: number, forward: number, dt: number) => void;
  'input:reset': () => void;
}

interface DragState {
  pointerId: number;
  mode: 'pan' | 'orbit';
  x: number;
  y: number;
  groundPoint: THREE.Vector3 | null;
}

/** Translates DOM pointer/keyboard input into namespaced camera-input events. */
export class CameraInput extends TypedEmitter<CameraInputEvents> {
  private readonly raycaster = new THREE.Raycaster();
  private readonly pointer = new THREE.Vector2();
  private readonly groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private readonly keys = new Set<string>();
  private readonly abortController = new AbortController();
  private readonly canvas: HTMLCanvasElement;
  private drag: DragState | null = null;

  constructor(private readonly camera: THREE.PerspectiveCamera, private readonly root: HTMLElement) {
    super();
    const canvas = root.querySelector<HTMLCanvasElement>('canvas');
    if (!canvas) throw new Error('Camera input requires a canvas inside its root element');
    this.canvas = canvas;
    this.bindInput();
  }

  update(dt: number): void {
    const right = Number(this.keys.has('d') || this.keys.has('arrowright'))
      - Number(this.keys.has('a') || this.keys.has('arrowleft'));
    const forward = Number(this.keys.has('w') || this.keys.has('arrowup'))
      - Number(this.keys.has('s') || this.keys.has('arrowdown'));
    if (right || forward) this.emit('input:move', right, forward, dt);
  }

  dispose(): void {
    this.abortController.abort();
    this.keys.clear();
    this.drag = null;
    this.canvas.classList.remove('is-dragging', 'is-orbiting');
  }

  private screenToGround(clientX: number, clientY: number): THREE.Vector3 | null {
    const rect = this.root.getBoundingClientRect();
    this.pointer.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.camera.updateMatrixWorld(true);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    return this.raycaster.ray.intersectPlane(this.groundPlane, new THREE.Vector3());
  }

  private bindInput(): void {
    const { signal } = this.abortController;
    this.root.addEventListener('contextmenu', (event) => event.preventDefault(), { signal });
    this.root.addEventListener('pointerdown', (event) => {
      const orbit = event.button === 1 || event.button === 2 || (event.button === 0 && event.shiftKey);
      this.drag = {
        pointerId: event.pointerId,
        mode: orbit ? 'orbit' : 'pan',
        x: event.clientX,
        y: event.clientY,
        groundPoint: orbit ? null : this.screenToGround(event.clientX, event.clientY),
      };
      this.root.setPointerCapture(event.pointerId);
      this.canvas.classList.toggle('is-orbiting', orbit);
      this.canvas.classList.toggle('is-dragging', !orbit);
    }, { signal });
    this.root.addEventListener('pointermove', (event) => {
      if (!this.drag || this.drag.pointerId !== event.pointerId) return;
      const deltaX = event.clientX - this.drag.x;
      const deltaY = event.clientY - this.drag.y;
      this.drag.x = event.clientX;
      this.drag.y = event.clientY;
      if (this.drag.mode === 'orbit') {
        this.emit('input:orbit', deltaX, deltaY);
        return;
      }
      const point = this.screenToGround(event.clientX, event.clientY);
      if (point && this.drag.groundPoint) {
        this.emit('input:pan', { x: this.drag.groundPoint.x - point.x, z: this.drag.groundPoint.z - point.z });
      }
      this.drag.groundPoint = point;
    }, { signal });
    const stopDragging = (event: PointerEvent): void => {
      if (!this.drag || this.drag.pointerId !== event.pointerId) return;
      this.drag = null;
      this.canvas.classList.remove('is-dragging', 'is-orbiting');
    };
    this.root.addEventListener('pointerup', stopDragging, { signal });
    this.root.addEventListener('pointercancel', stopDragging, { signal });
    this.root.addEventListener('wheel', (event) => {
      event.preventDefault();
      this.emit('input:zoom', event.deltaY);
    }, { passive: false, signal });

    window.addEventListener('keydown', (event) => {
      if (event.target instanceof HTMLElement && ['INPUT', 'TEXTAREA'].includes(event.target.tagName)) return;
      const key = event.key.toLowerCase();
      if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(key)) {
        event.preventDefault();
        this.keys.add(key);
      }
      if (event.key === '+' || event.key === '=' || event.code === 'NumpadAdd') this.emit('input:zoomStep', 1);
      if (event.key === '-' || event.key === '_' || event.code === 'NumpadSubtract') this.emit('input:zoomStep', -1);
      if (event.code === 'KeyR') this.emit('input:reset');
    }, { signal });
    window.addEventListener('keyup', (event) => this.keys.delete(event.key.toLowerCase()), { signal });
    window.addEventListener('blur', () => this.keys.clear(), { signal });
  }
}
