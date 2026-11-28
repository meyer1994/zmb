import { TypedEmitter } from 'tiny-typed-emitter';

import type { SimulationSpeed } from './simulation.ts';
import { WORLD_STYLES, type WorldStyleName } from './world.ts';

export interface KeyboardInputEvents {
  'input:zoomStep': (direction: number) => void;
  'input:move': (right: number, forward: number) => void;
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

  update(): void {
    const right = Number(this.keys.has('d') || this.keys.has('arrowright'))
      - Number(this.keys.has('a') || this.keys.has('arrowleft'));
    const forward = Number(this.keys.has('w') || this.keys.has('arrowup'))
      - Number(this.keys.has('s') || this.keys.has('arrowdown'));
    this.emit('input:move', right, forward);
  }

  dispose(): void {
    this.abortController.abort();
    this.keys.clear();
    this.emit('input:move', 0, 0);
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
  'input:addInfectedDots': () => void;
  'input:resetSimulation': () => void;
  'input:mapStyle': (style: WorldStyleName) => void;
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
        this.setActive(buttons, button);
        this.emit('input:simulationSpeed', simulationSpeed);
      }, { signal: this.abortController.signal });
    }

    root.querySelector<HTMLButtonElement>('[data-add-infected]')?.addEventListener('click', () => {
      this.emit('input:addInfectedDots');
    }, { signal: this.abortController.signal });

    root.querySelector<HTMLButtonElement>('[data-reset-simulation]')?.addEventListener('click', () => {
      this.emit('input:resetSimulation');
    }, { signal: this.abortController.signal });

    const styleButtons = [...root.querySelectorAll<HTMLButtonElement>('[data-map-style]')];
    for (const button of styleButtons) {
      button.addEventListener('click', () => {
        const style = button.dataset.mapStyle;
        if (!style || !Object.hasOwn(WORLD_STYLES, style)) return;
        const mapStyle = style as WorldStyleName;
        this.setActive(styleButtons, button);
        this.emit('input:mapStyle', mapStyle);
      }, { signal: this.abortController.signal });
    }
  }

  dispose(): void {
    this.abortController.abort();
  }

  private setActive(buttons: HTMLButtonElement[], selected: HTMLButtonElement): void {
    for (const button of buttons) {
      const active = button === selected;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    }
  }
}
