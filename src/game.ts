import { Timer } from 'three';

import { CameraController, type CameraOptions, DEFAULT_CAMERA_DISTANCE } from './camera.ts';
import { buildGeometryMask } from './geometry-mask.ts';
import { KeyboardInputs, UIInputs } from './inputs.ts';
import { SIMULATION_DEFAULT_DOMAIN_SPAN, SIMULATION_GRID_RESOLUTION } from './simulation.settings.ts';
import { Simulation, type SimulationCounts } from './simulation.ts';
import { type LoadedTile, Tiles } from './tiles.ts';
import {
  DEFAULT_TILE_ZOOM_RANGE,
  lngLatFromLocalPosition,
  type MapOrigin,
  type TileCoordinate,
  tilePosition,
  tileSpan,
  tileZoomFromDistance,
  type TileZoomRange,
  worldPositionFromLngLat,
  xyzFromLocalPosition,
} from './utils.ts';
import { World, type WorldStyle, type WorldStyleName } from './world.ts';

const cities = {
  'san-francisco': { lng: -122.405, lat: 37.789 },
  'new-york': { lng: -74.006, lat: 40.7128 },
  'los-angeles': { lng: -118.2437, lat: 34.0522 },
  'chicago': { lng: -87.6298, lat: 41.8781 },
  'mexico-city': { lng: -99.1332, lat: 19.4326 },
  'rio-de-janeiro': { lng: -43.1729, lat: -22.9068 },
  'buenos-aires': { lng: -58.3816, lat: -34.6037 },
  'lisbon': { lng: -9.1393, lat: 38.7223 },
  'london': { lng: -0.1276, lat: 51.5072 },
  'paris': { lng: 2.3522, lat: 48.8566 },
  'amsterdam': { lng: 4.9041, lat: 52.3676 },
  'berlin': { lng: 13.405, lat: 52.52 },
  'rome': { lng: 12.4964, lat: 41.9028 },
  'istanbul': { lng: 28.9784, lat: 41.0082 },
  'cairo': { lng: 31.2357, lat: 30.0444 },
  'nairobi': { lng: 36.8219, lat: -1.2921 },
  'dubai': { lng: 55.2708, lat: 25.2048 },
  'mumbai': { lng: 72.8777, lat: 19.076 },
  'delhi': { lng: 77.209, lat: 28.6139 },
  'singapore': { lng: 103.8198, lat: 1.3521 },
  'tokyo': { lng: 139.7671, lat: 35.6812 },
  'seoul': { lng: 126.978, lat: 37.5665 },
  'sydney': { lng: 151.2093, lat: -33.8688 },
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
  private cityKey: CityKey | null = 'san-francisco';
  private mapStyle: WorldStyleName | WorldStyle = 'midnight';
  private tileZoomRange: TileZoomRange = DEFAULT_TILE_ZOOM_RANGE;
  private targetTileKeys = new Set<string>();
  private displayedTileKeys = new Set<string>();
  private activeTileKeys = new Set<string>();
  private readonly loadedTileKeys = new Set<string>();
  private readonly requestedTileKeys = new Set<string>();
  private readonly tileData = new Map<string, LoadedTile>();
  private domainCenterX = 0;
  private domainCenterZ = 0;
  private domainSpan = SIMULATION_DEFAULT_DOMAIN_SPAN;
  private currentZoom = 14;
  private maskTimer: ReturnType<typeof setTimeout> | null = null;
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
    this.uiInputs.on('input:resetSimulation', () => this.resetSimulation());
    this.uiInputs.on('input:mapStyle', (style) => this.setStyle(style));
    this.uiInputs.on('input:city', (key) => {
      if (Object.hasOwn(cities, key)) this.setCity(key as CityKey);
    });
    this.uiInputs.on('input:coordinates', (latitude, longitude) => this.setCoordinates(latitude, longitude));

    // hook simulation to the view
    this.simulation.on('model', (model) => this.world.setAgentModel(model));
    this.simulation.on('dots', (frame) => this.world.updateDots(frame));
    this.simulation.on('counts', (counts) => this.updateSimulationCounts(counts));
    // update view on camera update
    this.camera.on('update', () => this.updateCameraView());

    this.tiles.on('tile:ready', (tile) => {
      this.requestedTileKeys.delete(tile.key);
      if (!this.activeTileKeys.has(tile.key)) return;
      this.world.addTile(tile);
      this.tileData.set(tile.key, tile);
      this.loadedTileKeys.add(tile.key);
      this.commitTileSetIfReady();
      this.scheduleMaskRebuild();
    });

    window.addEventListener('resize', () => this.world.resize(window.innerWidth, window.innerHeight));

    const [maxZoom] = await Promise.all([this.tiles.initialize(), this.world.initialize()]);
    await this.simulation.initialize(this.world.renderer);
    this.tileZoomRange = { minZoom: Math.min(13, maxZoom), maxZoom };
    this.tilesReady = true;
    if (this.simulation.model) this.world.setAgentModel(this.simulation.model);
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
    const focus = this.camera.focus;
    const zoom = tileZoomFromDistance(this.camera.distance, this.world.camera.fov, this.tileZoomRange);
    if (zoom !== this.currentZoom) {
      this.currentZoom = zoom;
      this.scheduleMaskRebuild();
    }
    const center = xyzFromLocalPosition(focus.x, focus.z, this.mapOrigin, zoom);
    const tiles = this.tilesAround(center);
    if (this.updateDomain(tiles)) this.scheduleMaskRebuild();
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

  /** Simulation domain = square bounding box of the tiles currently in view. */
  private updateDomain(tiles: readonly TileCoordinate[]): boolean {
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const tile of tiles) {
      const origin = tilePosition(tile, this.mapOrigin);
      const span = tileSpan(tile.z);
      minX = Math.min(minX, origin.x);
      maxX = Math.max(maxX, origin.x + span);
      minZ = Math.min(minZ, origin.z);
      maxZ = Math.max(maxZ, origin.z + span);
    }
    if (!Number.isFinite(minX)) return false;
    const centerX = (minX + maxX) / 2;
    const centerZ = (minZ + maxZ) / 2;
    const span = Math.max(maxX - minX, maxZ - minZ);
    if (centerX === this.domainCenterX && centerZ === this.domainCenterZ && span === this.domainSpan) return false;
    this.domainCenterX = centerX;
    this.domainCenterZ = centerZ;
    this.domainSpan = span;
    return true;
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
    for (const key of this.tileData.keys()) {
      if (!this.activeTileKeys.has(key)) this.tileData.delete(key);
    }
    this.scheduleMaskRebuild();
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
    this.setLocation(cities[key], key);
  }

  private setCoordinates(latitude: number, longitude: number): void {
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 85.0511 || Math.abs(longitude) > 180) return;
    this.setLocation({ lat: latitude, lng: longitude }, null);
  }

  private setLocation(origin: MapOrigin, cityKey: CityKey | null): void {
    if (cityKey !== this.cityKey || origin.lng !== this.mapOrigin.lng || origin.lat !== this.mapOrigin.lat) {
      this.targetTileKeys.clear();
      this.displayedTileKeys.clear();
      this.loadedTileKeys.clear();
      this.applyActiveTileKeys(new Set());
    }
    this.cityKey = cityKey;
    this.mapOrigin = origin;
    this.world.setMapOrigin(origin);
    this.domainCenterX = 0;
    this.domainCenterZ = 0;
    this.domainSpan = SIMULATION_DEFAULT_DOMAIN_SPAN;
    this.camera.focusAt(0, 0, DEFAULT_CAMERA_DISTANCE);
    this.simulation.reset(this.domainCenterX, this.domainCenterZ);
    this.scheduleMaskRebuild();

    const citySelect = document.querySelector<HTMLSelectElement>('[data-city-select]');
    if (citySelect) citySelect.value = cityKey ?? 'custom';
    const latitudeInput = document.querySelector<HTMLInputElement>('[name="latitude"]');
    const longitudeInput = document.querySelector<HTMLInputElement>('[name="longitude"]');
    if (latitudeInput) latitudeInput.value = String(origin.lat);
    if (longitudeInput) longitudeInput.value = String(origin.lng);
    this.updateCoordinateReadout(origin);
  }

  /** Respawns every agent inside the current view domain. */
  private resetSimulation(): void {
    this.simulation.reset(this.domainCenterX, this.domainCenterZ);
    this.scheduleMaskRebuild();
  }

  private scheduleMaskRebuild(): void {
    if (this.maskTimer !== null) clearTimeout(this.maskTimer);
    this.maskTimer = setTimeout(() => {
      this.maskTimer = null;
      this.rebuildGeometryMask();
    }, 200);
  }

  private rebuildGeometryMask(): void {
    // Wait for every in-view tile so the mask never encodes a half-loaded map.
    if (![...this.targetTileKeys].every((key) => this.loadedTileKeys.has(key))) return;
    const projectedOrigin = worldPositionFromLngLat(this.mapOrigin.lng, this.mapOrigin.lat);
    const fallbackZoom = this.currentZoom === this.tileZoomRange.minZoom ? this.tileZoomRange.maxZoom : this.currentZoom - 1;
    this.simulation.setGeometryMask(buildGeometryMask({
      tiles: [...this.tileData.values()].filter((tile) => this.activeTileKeys.has(tile.key)),
      centerX: this.domainCenterX,
      centerZ: this.domainCenterZ,
      span: this.domainSpan,
      resolution: SIMULATION_GRID_RESOLUTION,
      worldOffsetX: projectedOrigin.x,
      worldOffsetZ: projectedOrigin.z,
      zoom: this.currentZoom,
      fallbackZoom,
    }));
  }

  private updateSimulationCounts(counts: SimulationCounts): void {
    const agents = document.querySelector<HTMLElement>('[data-agent-total]');
    const infected = document.querySelector<HTMLElement>('[data-infected-count]');
    if (agents) agents.textContent = counts.agents.toLocaleString('en-US');
    if (infected) infected.textContent = counts.infected.toLocaleString('en-US');
  }

  private updateCoordinateReadout(coordinates: MapOrigin): void {
    const element = document.querySelector<HTMLElement>('#coordinates');
    if (!element) return;
    const latHemisphere = coordinates.lat >= 0 ? 'N' : 'S';
    const lonHemisphere = coordinates.lng >= 0 ? 'E' : 'W';
    element.textContent = `${Math.abs(coordinates.lat).toFixed(4)}° ${latHemisphere} / ${Math.abs(coordinates.lng).toFixed(4)}° ${lonHemisphere}`;
  }
}
