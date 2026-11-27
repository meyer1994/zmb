import { TypedEmitter } from 'tiny-typed-emitter';
import type { SimulationSpeed } from './simulation.ts';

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

export interface UIInputEvents {
  'input:simulationSpeed': (speed: SimulationSpeed) => void;
}

/** Binds UI controls and emits typed input events for application features. */
export class UIInputs extends TypedEmitter<UIInputEvents> {
  private readonly abortController = new AbortController();

  constructor(root: ParentNode = document) {
    super();
    const buttons = [...root.querySelectorAll<HTMLButtonElement>('[data-simulation-speed]')];
    for (const button of buttons) {
      button.addEventListener('click', () => {
        const speed = Number(button.dataset.simulationSpeed);
        if (![1, 2, 4, 8, 16].includes(speed)) return;
        const simulationSpeed = speed as SimulationSpeed;
        this.setActiveSpeed(buttons, button);
        this.emit('input:simulationSpeed', simulationSpeed);
      }, { signal: this.abortController.signal });
    }
  }

  dispose(): void {
    this.abortController.abort();
  }

  private setActiveSpeed(buttons: HTMLButtonElement[], selected: HTMLButtonElement): void {
    for (const button of buttons) {
      const active = button === selected;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    }
  }
}
