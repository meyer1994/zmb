import { Timer } from 'three';

import { CameraController, type CameraOptions, DEFAULT_CAMERA_DISTANCE } from './camera.ts';
import { KeyboardInputs, UIInputs } from './inputs.ts';
import { Simulation } from './simulation.ts';
import { Tiles } from './tiles.ts';
import {
  DEFAULT_TILE_ZOOM_RANGE,
  lngLatFromLocalPosition,
  type MapOrigin,
  type TileCoordinate,
  tileZoomFromDistance,
  type TileZoomRange,
  worldPositionFromLngLat,
  worldPositionFromLocal,
  xyzFromLocalPosition,
} from './utils.ts';
import { World, type WorldStyle, type WorldStyleName } from './world.ts';

const cities = {
  'san-francisco': { lng: -122.405, lat: 37.789 },
  'lisbon': { lng: -9.1393, lat: 38.7223 },
  'tokyo': { lng: 139.7671, lat: 35.6812 },
};
type CityKey = keyof typeof cities;
const TILE_BUFFER_RADIUS = 3;

/** Application lifecycle and event wiring for camera, tiles, simulation, and renderer. */
export class Game {
  private readonly root: HTMLElement;
  private world!: World;
  private camera!: CameraController;
  private kbInputs!: KeyboardInputs;
  private uiInputs!: UIInputs;
  private tiles!: Tiles;
  private simulation!: Simulation;
  private mapOrigin: MapOrigin = cities['san-francisco'];
  private cityKey: CityKey = 'san-francisco';
  private mapStyle: WorldStyleName | WorldStyle = 'default';
  private tileZoomRange: TileZoomRange = DEFAULT_TILE_ZOOM_RANGE;
  private targetTileKeys = new Set<string>();
  private displayedTileKeys = new Set<string>();
  private activeTileKeys = new Set<string>();
  private readonly loadedTileKeys = new Set<string>();
  private readonly requestedTileKeys = new Set<string>();
  private tilesReady = false;
  private readonly timer = new Timer();
  private initialized = false;
  private running = false;

  /** Pass a CSS selector for the element that will contain the Three.js canvas. */
  constructor(query: string, private readonly opts: CameraOptions = {}) {
    const root = document.querySelector<HTMLElement>(query);
    if (!root) throw new Error(`Game render container not found: ${query}`);
    this.root = root;
  }

  setStyle(style: WorldStyleName | WorldStyle): void {
    this.mapStyle = style;
    if (this.initialized) this.world.setStyle(style);
  }

  async init(): Promise<void> {
    if (this.initialized) return;

    this.tiles = new Tiles();
    this.world = new World(this.root);
    this.world.setStyle(this.mapStyle);
    this.simulation = new Simulation();
    this.uiInputs = new UIInputs(); // buttons on the UI
    this.kbInputs = new KeyboardInputs();

    // canvas is needed so we can listen for inputs on the canvas element
    this.camera = new CameraController(this.world.camera, this.world.canvas, this.opts);

    // set the map origin and update the view
    this.world.setMapOrigin(this.mapOrigin);
    this.world.updateView(this.camera.distance);

    // hook keyboard inputs to actions
    this.kbInputs.on('input:reset', () => this.camera.reset());
    this.kbInputs.on('input:zoomStep', (direction) => this.camera.zoomByStep(direction));
    this.kbInputs.on('input:move', (right, forward) => this.camera.setMovement(right, forward));
    // hook UI inputs to actions
    this.uiInputs.on('input:agentCount', (count) => this.simulation.setAgentCount(count));
    this.uiInputs.on('input:agentSpeed', (speed) => this.simulation.setAgentSpeed(speed));
    this.uiInputs.on('input:infectionRadius', (radius) => this.simulation.setInfectionRadius(radius));
    this.uiInputs.on('input:infectionRate', (rate) => this.simulation.setInfectionRate(rate));
    this.uiInputs.on('input:initialInfectedCount', (count) => this.simulation.setInitialInfectedCount(count));
    this.uiInputs.on('input:addInfectedDots', (count) => this.simulation.addRandomInfectedDots(count));
    this.uiInputs.on('input:resetSimulation', () => this.resetSimulationAtViewCenter());
    this.uiInputs.on('input:mapStyle', (style) => this.setStyle(style));

    // hook simulation to the view
    this.simulation.on('update:dots', (frame) => this.world.updateDots(frame));
    // update view on camera update
    this.camera.on('update', () => this.updateCameraView());

    this.tiles.on('tile:ready', (tile) => {
      this.requestedTileKeys.delete(tile.key);
      if (!this.activeTileKeys.has(tile.key)) return;
      this.world.addTile(tile);
      this.simulation.addTile(tile);
      this.loadedTileKeys.add(tile.key);
      this.commitTileSetIfReady();
    });

    document.querySelectorAll<HTMLButtonElement>('.location-chip').forEach((button) => {
      button.addEventListener('click', () => {
        const key = button.dataset.location;
        if (key && key in cities) this.setCity(key as CityKey);
      });
    });
    window.addEventListener('resize', () => this.world.resize(window.innerWidth, window.innerHeight));

    const [maxZoom] = await Promise.all([this.tiles.initialize(), this.world.initialize()]);
    await this.simulation.initialize(this.world.renderer, this.world.scene);
    this.tileZoomRange = { minZoom: Math.min(13, maxZoom), maxZoom };
    this.simulation.setTileZoomRange(this.tileZoomRange);
    this.tilesReady = true;
    this.setCity('san-francisco');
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
      this.kbInputs.update();
      this.camera.update(dt);
      this.simulation.compute(dt);
      this.world.render();
    });
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.world.renderer.setAnimationLoop(null);
    this.simulation.stop();
    this.timer.disconnect();
    this.timer.reset();
  }

  private updateCameraView(): void {
    this.world.updateView(this.camera.distance);
    this.world.setDotBrightness(this.camera.zoomOutFactor);
    this.simulation.setDotBrightness(this.camera.zoomOutFactor);
    const focus = this.camera.focus;
    const zoom = tileZoomFromDistance(this.camera.distance, this.world.camera.fov, this.tileZoomRange);
    const center = xyzFromLocalPosition(focus.x, focus.z, this.mapOrigin, zoom);
    this.simulation.setTileZoom(center.z);
    const tiles = this.tilesAround(center);
    this.syncActiveTiles(new Set(tiles.map((tile) => this.tileKey(tile))));
    if (this.tilesReady) {
      for (const tile of tiles) {
        const key = this.tileKey(tile);
        if (this.loadedTileKeys.has(key) || this.requestedTileKeys.has(key)) continue;
        this.requestedTileKeys.add(key);
        this.tiles.load(tile.x, tile.y, tile.z);
      }
    }
    this.updateCoordinateReadout(lngLatFromLocalPosition(focus.x, focus.z, this.mapOrigin));
  }

  private syncActiveTiles(keys: ReadonlySet<string>): void {
    if (this.targetTileKeys.size === keys.size && [...keys].every((key) => this.targetTileKeys.has(key))) return;
    this.targetTileKeys = new Set(keys);
    this.applyActiveTileKeys(new Set([...this.displayedTileKeys, ...this.targetTileKeys]));
    this.commitTileSetIfReady();
  }

  private commitTileSetIfReady(): void {
    if (![...this.targetTileKeys].every((key) => this.loadedTileKeys.has(key))) return;
    this.displayedTileKeys = new Set(this.targetTileKeys);
    this.applyActiveTileKeys(this.displayedTileKeys);
  }

  private applyActiveTileKeys(keys: ReadonlySet<string>): void {
    this.activeTileKeys = new Set(keys);
    for (const key of this.loadedTileKeys) {
      if (!this.activeTileKeys.has(key)) this.loadedTileKeys.delete(key);
    }
    for (const key of this.requestedTileKeys) {
      if (!this.activeTileKeys.has(key)) this.requestedTileKeys.delete(key);
    }
    this.world.setActiveTileKeys(this.activeTileKeys);
    this.simulation.setActiveTileKeys(this.activeTileKeys);
  }

  private tilesAround(center: TileCoordinate): TileCoordinate[] {
    const count = 2 ** center.z;
    const tiles: TileCoordinate[] = [];
    for (let y = Math.max(0, center.y - TILE_BUFFER_RADIUS); y <= Math.min(count - 1, center.y + TILE_BUFFER_RADIUS); y += 1) {
      for (let x = center.x - TILE_BUFFER_RADIUS; x <= center.x + TILE_BUFFER_RADIUS; x += 1) {
        tiles.push({ x, y, z: center.z });
      }
    }
    return tiles.sort((a, b) => Math.hypot(a.x - center.x, a.y - center.y) - Math.hypot(b.x - center.x, b.y - center.y));
  }

  private tileKey(tile: TileCoordinate): string {
    return `${tile.z}/${tile.x}/${tile.y}`;
  }

  private setCity(key: CityKey): void {
    if (key !== this.cityKey) {
      this.targetTileKeys.clear();
      this.displayedTileKeys.clear();
      this.loadedTileKeys.clear();
      this.applyActiveTileKeys(new Set());
      this.cityKey = key;
    }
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

  private resetSimulationAtViewCenter(): void {
    const focus = this.camera.focus;
    const center = worldPositionFromLocal(focus.x, focus.z, this.mapOrigin);
    this.simulation.reset(center.x, center.z, focus.x, focus.z);
  }

  private updateCoordinateReadout(coordinates: MapOrigin): void {
    const element = document.querySelector<HTMLElement>('#coordinates');
    if (!element) return;
    const latHemisphere = coordinates.lat >= 0 ? 'N' : 'S';
    const lonHemisphere = coordinates.lng >= 0 ? 'E' : 'W';
    element.textContent = `${Math.abs(coordinates.lat).toFixed(4)}° ${latHemisphere} / ${Math.abs(coordinates.lng).toFixed(4)}° ${lonHemisphere}`;
  }
}
