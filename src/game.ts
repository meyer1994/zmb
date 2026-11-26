import { Timer } from 'three';
import { CameraController, DEFAULT_CAMERA_DISTANCE } from './camera.ts';
import { CameraInput } from './inputs.ts';
import { Simulation } from './simulation.ts';
import { TileLoader } from './tiles.ts';
import { World } from './world.ts';

const cities = {
  'san-francisco': { lng: -122.405, lat: 37.789 },
  lisbon: { lng: -9.1393, lat: 38.7223 },
  tokyo: { lng: 139.7671, lat: 35.6812 },
};
type CityKey = keyof typeof cities;

/** Application lifecycle and event wiring for camera, tile loader, and renderer. */
export class Game {
  private readonly root: HTMLElement;
  private world!: World;
  private camera!: CameraController;
  private inputs!: CameraInput;
  private loader!: TileLoader;
  private simulation!: Simulation;
  private readonly timer = new Timer();
  private initialized = false;
  private running = false;

  /** Pass a CSS selector for the element that will contain the Three.js canvas. */
  constructor(containerQuery: string) {
    const root = document.querySelector<HTMLElement>(containerQuery);
    if (!root) throw new Error(`Game render container not found: ${containerQuery}`);
    this.root = root;
  }

  async init(): Promise<void> {
    if (this.initialized) return;

    this.world = new World(this.root);
    this.camera = new CameraController(this.world.camera);
    this.inputs = new CameraInput(this.world.camera, this.root);
    this.loader = new TileLoader();
    this.simulation = new Simulation(this.world.scene, this.camera);
    this.world.updateCamera(this.camera);

    this.inputs.on('input:pan', ({ x, z }) => this.camera.panByGroundDelta(x, z));
    this.inputs.on('input:orbit', (deltaX, deltaY) => this.camera.orbitByPixels(deltaX, deltaY));
    this.inputs.on('input:zoom', (deltaY) => this.camera.zoomByWheel(deltaY));
    this.inputs.on('input:zoomStep', (direction) => this.camera.zoomByStep(direction));
    this.inputs.on('input:move', (right, forward, dt) => this.camera.moveByKeys(right, forward, dt));
    this.inputs.on('input:reset', () => this.camera.resetView());

    this.camera.on('update:xyz', ({ x, y, z }) => this.loader.load(x, y, z));
    this.camera.on('update:lnglat', (coordinates) => this.updateCoordinateReadout(coordinates));
    this.camera.on('update', (camera) => this.world.updateCamera(camera));

    this.loader.on('tile:loaded', (tile) => {
      this.world.update(tile);
      this.simulation.addTile(tile);
    });
    this.loader.on('tile:removed', (key) => {
      this.world.remove(key);
      this.simulation.removeTile(key);
    });
    this.loader.on('tiles:view', (view) => this.world.setTileView(view));

    document.querySelectorAll<HTMLButtonElement>('.location-chip').forEach((button) => {
      button.addEventListener('click', () => {
        const key = button.dataset.location;
        if (key && key in cities) this.setCity(key as CityKey);
      });
    });
    window.addEventListener('resize', () => this.world.resize(window.innerWidth, window.innerHeight));

    this.setCity('san-francisco');
    const initialTile = this.camera.worldToTile(this.camera.tileZoomLevel);
    this.loader.load(initialTile.x, initialTile.y, initialTile.z);

    const maxZoom = await this.loader.initialize();
    this.camera.setTileZoomRange(Math.min(13, maxZoom), maxZoom);
    this.initialized = true;
  }

  start(): void {
    if (!this.initialized) throw new Error('Call Game.init() before Game.start()');
    if (this.running) return;
    this.running = true;
    this.timer.connect(document);
    this.world.renderer.setAnimationLoop((timestamp) => {
      this.timer.update(timestamp);
      const dt = Math.min(this.timer.getDelta(), 0.05);
      this.inputs.update(dt);
      this.camera.update(dt);
      this.simulation.update(dt);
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
