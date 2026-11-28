import { TypedEmitter } from 'tiny-typed-emitter';

import { DEFAULT_SIMULATION_SETTINGS } from './simulation.ts';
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
  'input:agentCount': (count: number) => void;
  'input:agentSpeed': (speed: number) => void;
  'input:addInfectedDots': () => void;
  'input:resetSimulation': () => void;
  'input:mapStyle': (style: WorldStyleName) => void;
}

/** Binds UI controls and emits typed input events for application features. */
export class UIInputs extends TypedEmitter<UIInputEvents> {
  private readonly abortController = new AbortController();

  constructor(root: ParentNode = document) {
    super();
    const countSlider = root.querySelector<HTMLInputElement>('[data-agent-count]');
    const countOutput = root.querySelector<HTMLOutputElement>('[data-agent-count-value]');
    if (countSlider) {
      countSlider.value = String(DEFAULT_SIMULATION_SETTINGS.agentCount);
      const updateCountOutput = (): void => {
        if (countOutput) countOutput.value = Number(countSlider.value).toLocaleString();
      };
      updateCountOutput();
      countSlider.addEventListener('input', updateCountOutput, { signal: this.abortController.signal });
      countSlider.addEventListener('change', () => {
        this.emit('input:agentCount', Number(countSlider.value));
      }, { signal: this.abortController.signal });
    }

    const speedSlider = root.querySelector<HTMLInputElement>('[data-agent-speed]');
    const speedOutput = root.querySelector<HTMLOutputElement>('[data-agent-speed-value]');
    if (speedSlider) {
      speedSlider.value = String(DEFAULT_SIMULATION_SETTINGS.agentSpeed);
      speedSlider.addEventListener('input', () => {
        const speed = Number(speedSlider.value);
        if (speedOutput) speedOutput.value = `${speed}×`;
        this.emit('input:agentSpeed', speed);
      }, { signal: this.abortController.signal });
      speedSlider.dispatchEvent(new Event('input'));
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
