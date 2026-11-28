import { TypedEmitter } from 'tiny-typed-emitter';

import { DEFAULT_SIMULATION_SETTINGS, SIMULATION_SETTING_RANGES } from './simulation.settings.ts';
import { WORLD_STYLES, type WorldStyleName } from './world.ts';

function configureSlider(slider: HTMLInputElement, range: { min: number; max: number; step: number }, value: number): void {
  slider.min = String(range.min);
  slider.max = String(range.max);
  slider.step = String(range.step);
  slider.value = String(value);
}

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
  'input:infectionRadius': (radius: number) => void;
  'input:infectionRate': (rate: number) => void;
  'input:initialInfectedCount': (count: number) => void;
  'input:addInfectedDots': (count: number) => void;
  'input:resetSimulation': () => void;
  'input:mapStyle': (style: WorldStyleName) => void;
  'input:city': (key: string) => void;
  'input:coordinates': (latitude: number, longitude: number) => void;
}

/** Binds UI controls and emits typed input events for application features. */
export class UIInputs extends TypedEmitter<UIInputEvents> {
  private readonly abortController = new AbortController();

  constructor(root: ParentNode = document) {
    super();
    const controlPanel = root.querySelector<HTMLDetailsElement>('[data-control-panel]');
    if (controlPanel) {
      const mobileViewport = window.matchMedia('(max-width: 700px)');
      controlPanel.open = !mobileViewport.matches;
      mobileViewport.addEventListener('change', () => {
        controlPanel.open = !mobileViewport.matches;
      }, { signal: this.abortController.signal });
    }

    const countSlider = root.querySelector<HTMLInputElement>('[data-agent-count]');
    const countOutput = root.querySelector<HTMLOutputElement>('[data-agent-count-value]');
    if (countSlider) {
      configureSlider(countSlider, SIMULATION_SETTING_RANGES.agentCount, DEFAULT_SIMULATION_SETTINGS.agentCount);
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
      configureSlider(speedSlider, SIMULATION_SETTING_RANGES.agentSpeed, DEFAULT_SIMULATION_SETTINGS.agentSpeed);
      speedSlider.addEventListener('input', () => {
        const speed = Number(speedSlider.value);
        if (speedOutput) speedOutput.value = `${speed}×`;
        this.emit('input:agentSpeed', speed);
      }, { signal: this.abortController.signal });
      speedSlider.dispatchEvent(new Event('input'));
    }

    const infectionRadiusSlider = root.querySelector<HTMLInputElement>('[data-infection-radius]');
    const infectionRadiusOutput = root.querySelector<HTMLOutputElement>('[data-infection-radius-value]');
    if (infectionRadiusSlider) {
      configureSlider(infectionRadiusSlider, SIMULATION_SETTING_RANGES.infectionRadius, DEFAULT_SIMULATION_SETTINGS.infectionRadius);
      infectionRadiusSlider.addEventListener('input', () => {
        const radius = Number(infectionRadiusSlider.value);
        if (infectionRadiusOutput) infectionRadiusOutput.value = radius.toFixed(2);
        this.emit('input:infectionRadius', radius);
      }, { signal: this.abortController.signal });
      infectionRadiusSlider.dispatchEvent(new Event('input'));
    }

    const infectionRateSlider = root.querySelector<HTMLInputElement>('[data-infection-rate]');
    const infectionRateOutput = root.querySelector<HTMLOutputElement>('[data-infection-rate-value]');
    if (infectionRateSlider) {
      configureSlider(infectionRateSlider, SIMULATION_SETTING_RANGES.infectionRate, DEFAULT_SIMULATION_SETTINGS.infectionRate);
      infectionRateSlider.addEventListener('input', () => {
        const rate = Number(infectionRateSlider.value);
        if (infectionRateOutput) infectionRateOutput.value = rate.toFixed(2);
        this.emit('input:infectionRate', rate);
      }, { signal: this.abortController.signal });
      infectionRateSlider.dispatchEvent(new Event('input'));
    }

    const initialInfectedSlider = root.querySelector<HTMLInputElement>('[data-initial-infected-count]');
    const initialInfectedOutput = root.querySelector<HTMLOutputElement>('[data-initial-infected-count-value]');
    if (initialInfectedSlider) {
      configureSlider(initialInfectedSlider, SIMULATION_SETTING_RANGES.initialInfectedCount, DEFAULT_SIMULATION_SETTINGS.initialInfectedCount);
      initialInfectedSlider.addEventListener('input', () => {
        const count = Number(initialInfectedSlider.value);
        if (initialInfectedOutput) initialInfectedOutput.value = String(count);
        this.emit('input:initialInfectedCount', count);
      }, { signal: this.abortController.signal });
      initialInfectedSlider.dispatchEvent(new Event('input'));
    }

    root.querySelectorAll<HTMLButtonElement>('[data-add-infected]').forEach((button) => {
      button.addEventListener('click', () => {
        const count = Number(button.dataset.addInfected);
        if (Number.isInteger(count) && count > 0) this.emit('input:addInfectedDots', count);
      }, { signal: this.abortController.signal });
    });

    root.querySelector<HTMLButtonElement>('[data-reset-simulation]')?.addEventListener('click', () => {
      this.emit('input:resetSimulation');
    }, { signal: this.abortController.signal });

    const coordinateForm = root.querySelector<HTMLFormElement>('[data-coordinate-form]');
    coordinateForm?.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!coordinateForm.reportValidity()) return;
      const latitudeInput = coordinateForm.querySelector<HTMLInputElement>('[name="latitude"]');
      const longitudeInput = coordinateForm.querySelector<HTMLInputElement>('[name="longitude"]');
      if (!latitudeInput || !longitudeInput) return;
      const latitude = Number(latitudeInput.value);
      const longitude = Number(longitudeInput.value);
      if (Number.isFinite(latitude) && Number.isFinite(longitude)) this.emit('input:coordinates', latitude, longitude);
    }, { signal: this.abortController.signal });

    const citySelect = root.querySelector<HTMLSelectElement>('[data-city-select]');
    citySelect?.addEventListener('change', () => {
      this.emit('input:city', citySelect.value);
    }, { signal: this.abortController.signal });

    const styleSelect = root.querySelector<HTMLSelectElement>('[data-map-style]');
    if (styleSelect) {
      styleSelect.value = 'midnight';
      styleSelect.addEventListener('change', () => {
        const style = styleSelect.value;
        if (!Object.hasOwn(WORLD_STYLES, style)) return;
        this.emit('input:mapStyle', style as WorldStyleName);
      }, { signal: this.abortController.signal });
    }
  }

  dispose(): void {
    this.abortController.abort();
  }
}
