import { Timer } from 'three';
import { CameraController, DEFAULT_CAMERA_DISTANCE } from './camera.ts';
import { CameraInput } from './inputs.ts';
import { Simulation, type SimulationSpeed } from './simulation.ts';
import { Tiles } from './tiles.ts';
import { World } from './world.ts';

const cities = {
  'san-francisco': { lng: -122.405, lat: 37.789 },
  lisbon: { lng: -9.1393, lat: 38.7223 },
  tokyo: { lng: 139.7671, lat: 35.6812 },
};
type CityKey = keyof typeof cities;

/** Application lifecycle and event wiring for camera, tiles, simulation, and renderer. */
export class Game {
  private readonly root: HTMLElement;
  private world!: World;
  private camera!: CameraController;
  private inputs!: CameraInput;
  private tiles!: Tiles;
  private simulation!: Simulation;
  private readonly timer = new Timer();
  private initialized = false;
  private running = false;

  /** Pass a CSS selector for the element that will contain the Three.js canvas. */
  constructor(query: string) {
    const root = document.querySelector<HTMLElement>(query);
    if (!root) throw new Error(`Game render container not found: ${query}`);
    this.root = root;
  }

  async init(): Promise<void> {
    if (this.initialized) return;

    this.tiles = new Tiles();
    this.world = new World(this.root);
    this.camera = new CameraController(this.world.camera);
    this.inputs = new CameraInput(this.world.camera, this.root);
    this.simulation = new Simulation(this.world.scene, this.camera);
    this.world.updateCamera(this.camera);

    this.inputs.on('input:reset', () => this.camera.reset());
    this.inputs.on('input:zoom', (z) => this.camera.zoom(z));
    this.inputs.on('input:pan', ({ x, z }) => this.camera.pan(x, z));
    this.inputs.on('input:orbit', (x) => this.camera.orbit(x));
    this.inputs.on('input:move', (r, f, dt) => this.camera.move(r, f, dt));

    this.camera.on('update', (c) => this.world.updateCamera(c));
    this.camera.on('update:xyz', ({ x, y, z }) => this.tiles.load(x, y, z));
    this.camera.on('update:lnglat', (coordinates) => this.updateCoordinateReadout(coordinates));
    this.tiles.on('tile:ready', (tile) => {
      this.world.addTile(tile);
      this.simulation.addTile(tile);
    });

    this.bindSimulationSpeedControls();

    document.querySelectorAll<HTMLButtonElement>('.location-chip').forEach((button) => {
      button.addEventListener('click', () => {
        const key = button.dataset.location;
        if (key && key in cities) this.setCity(key as CityKey);
      });
    });
    window.addEventListener('resize', () => this.world.resize(window.innerWidth, window.innerHeight));

    this.setCity('san-francisco');
    const initialTile = this.camera.worldToTile(this.camera.tileZoomLevel);
    this.tiles.load(initialTile.x, initialTile.y, initialTile.z);

    const maxZoom = await this.tiles.initialize();
    this.camera.setTileZoomRange(Math.min(13, maxZoom), maxZoom);
    this.initialized = true;
  }

  start(): void {
    if (!this.initialized) throw new Error('Call Game.init() before Game.start()');
    if (this.running) return;
    this.running = true;
    this.simulation.start();
    this.timer.connect(document);
    this.world.renderer.setAnimationLoop((timestamp) => {
      this.timer.update(timestamp);
      const dt = Math.min(this.timer.getDelta(), 0.05);
      this.inputs.update(dt);
      this.camera.update(dt);
      this.simulation.tick(dt);
      this.world.render();
    });
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.world.renderer.setAnimationLoop(null);
    this.timer.disconnect();
    this.timer.reset();
  }

  private bindSimulationSpeedControls(): void {
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('[data-simulation-speed]')];
    buttons.forEach((button) => {
      button.addEventListener('click', () => {
        const speed = Number(button.dataset.simulationSpeed);
        if (![1, 2, 4, 8, 16].includes(speed)) return;
        this.simulation.setSpeed(speed as SimulationSpeed);
        buttons.forEach((option) => {
          const active = option === button;
          option.classList.toggle('is-active', active);
          option.setAttribute('aria-pressed', String(active));
        });
      });
    });
  }

  private setCity(key: CityKey): void {
    const city = cities[key];
    this.camera.setCenter(city.lng, city.lat);
    this.camera.setDistance(DEFAULT_CAMERA_DISTANCE);
    this.simulation?.setCenter(this.camera.worldCenter.x, this.camera.worldCenter.y);
    document.querySelectorAll<HTMLButtonElement>('.location-chip').forEach((button) => {
      const selected = button.dataset.location === key;
      button.classList.toggle('is-active', selected);
      if (selected) button.setAttribute('aria-current', 'location');
      else button.removeAttribute('aria-current');
    });
    this.updateCoordinateReadout(this.camera.coordinates());
  }

  private updateCoordinateReadout(coordinates: { lng: number; lat: number }): void {
    const element = document.querySelector<HTMLElement>('#coordinates');
    if (!element) return;
    const latHemisphere = coordinates.lat >= 0 ? 'N' : 'S';
    const lonHemisphere = coordinates.lng >= 0 ? 'E' : 'W';
    element.textContent = `${Math.abs(coordinates.lat).toFixed(4)}° ${latHemisphere} / ${Math.abs(coordinates.lng).toFixed(4)}° ${lonHemisphere}`;
  }
}
