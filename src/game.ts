import { Timer } from 'three';
import { CameraController, DEFAULT_CAMERA_DISTANCE } from './camera.ts';
import { KeyboardInputs } from './inputs.ts';
import { Simulation, type SimulationSpeed } from './simulation.ts';
import { Tiles } from './tiles.ts';
import { World } from './world.ts';
import {
  DEFAULT_TILE_ZOOM_RANGE,
  lngLatFromLocalPosition,
  tileZoomFromDistance,
  worldPositionFromLngLat,
  xyzFromLocalPosition,
  type MapOrigin,
  type TileZoomRange,
} from './utils.ts';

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
  private inputs!: KeyboardInputs;
  private tiles!: Tiles;
  private simulation!: Simulation;
  private mapOrigin: MapOrigin = cities['san-francisco'];
  private tileZoomRange: TileZoomRange = DEFAULT_TILE_ZOOM_RANGE;
  private activeTileKeys: ReadonlySet<string> | null = null;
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
    this.camera = new CameraController(this.world.camera, this.world.canvas);
    this.inputs = new KeyboardInputs();
    this.simulation = new Simulation();
    this.world.setMapOrigin(this.mapOrigin);
    this.world.updateView(this.camera.distance);

    this.inputs.on('input:reset', () => this.camera.reset());
    this.inputs.on('input:zoomStep', (direction) => this.camera.zoomByStep(direction));
    this.inputs.on('input:move', (right, forward, dt) => this.camera.move(right, forward, dt));

    this.simulation.on('update:dot', (frame) => this.world.updateDots(frame));

    this.camera.on('update', () => this.updateCameraView());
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

    const maxZoom = await this.tiles.initialize();
    this.tileZoomRange = { minZoom: Math.min(13, maxZoom), maxZoom };
    this.simulation.setTileZoomRange(this.tileZoomRange);
    this.updateCameraView();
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
      this.camera.update();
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

  private updateCameraView(): void {
    this.world.updateView(this.camera.distance);
    const focus = this.camera.focus;
    const zoom = tileZoomFromDistance(this.camera.distance, this.world.camera.fov, this.tileZoomRange);
    const tile = xyzFromLocalPosition(focus.x, focus.z, this.mapOrigin, zoom);
    this.simulation.setTileZoom(tile.z);
    const activeTileKeys = this.tiles.load(tile.x, tile.y, tile.z);
    this.syncActiveTiles(activeTileKeys);
    this.updateCoordinateReadout(lngLatFromLocalPosition(focus.x, focus.z, this.mapOrigin));
  }

  private syncActiveTiles(keys: ReadonlySet<string>): void {
    if (keys === this.activeTileKeys) return;
    this.activeTileKeys = keys;
    this.world.setActiveTileKeys(keys);
    this.simulation.setActiveTileKeys(keys);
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
    this.mapOrigin = cities[key];
    this.world.setMapOrigin(this.mapOrigin);
    const position = worldPositionFromLngLat(this.mapOrigin.lng, this.mapOrigin.lat);
    this.simulation.setCenter(position.x, position.z);
    this.camera.focusAt(0, 0, DEFAULT_CAMERA_DISTANCE);
    document.querySelectorAll<HTMLButtonElement>('.location-chip').forEach((button) => {
      const selected = button.dataset.location === key;
      button.classList.toggle('is-active', selected);
      if (selected) button.setAttribute('aria-current', 'location');
      else button.removeAttribute('aria-current');
    });
    this.updateCoordinateReadout(this.mapOrigin);
  }

  private updateCoordinateReadout(coordinates: MapOrigin): void {
    const element = document.querySelector<HTMLElement>('#coordinates');
    if (!element) return;
    const latHemisphere = coordinates.lat >= 0 ? 'N' : 'S';
    const lonHemisphere = coordinates.lng >= 0 ? 'E' : 'W';
    element.textContent = `${Math.abs(coordinates.lat).toFixed(4)}° ${latHemisphere} / ${Math.abs(coordinates.lng).toFixed(4)}° ${lonHemisphere}`;
  }
}
