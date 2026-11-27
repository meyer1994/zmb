import { TypedEmitter } from 'tiny-typed-emitter';

export interface KeyboardInputEvents {
  'input:zoomStep': (direction: number) => void;
  'input:move': (right: number, forward: number, dt: number) => void;
  'input:reset': () => void;
}

/** Translates keyboard shortcuts into camera commands; MapControls owns pointer and wheel input. */
export class KeyboardInputs extends TypedEmitter<KeyboardInputEvents> {
  private readonly keys = new Set<string>();
  private readonly abortController = new AbortController();

  constructor() {
    super();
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
  }

  private bindInput(): void {
    const { signal } = this.abortController;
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
