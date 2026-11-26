import { CameraController, DEFAULT_CAMERA_DISTANCE } from './camera.ts';
import { TileLoader } from './tiles.ts';
import { World } from './world.ts';
import './style.css';

const worldElement = document.querySelector<HTMLElement>('#world')!;
const statusElement = document.querySelector<HTMLElement>('#world-status')!;
const tileCountElement = document.querySelector<HTMLElement>('#tile-count')!;
const coordinatesElement = document.querySelector<HTMLElement>('#coordinates')!;
const cityButtons = [...document.querySelectorAll<HTMLButtonElement>('.location-chip')];

const cities = {
  'san-francisco': { lng: -122.405, lat: 37.789 },
  lisbon: { lng: -9.1393, lat: 38.7223 },
  tokyo: { lng: 139.7671, lat: 35.6812 },
};
type CityKey = keyof typeof cities;

const world = new World(worldElement);
const camera = new CameraController(world.camera, world.canvas);
const tiles = new TileLoader(camera);
world.connect(camera, tiles);

function updateCoordinateReadout(): void {
  const { lng, lat } = camera.coordinates();
  const latHemisphere = lat >= 0 ? 'N' : 'S';
  const lonHemisphere = lng >= 0 ? 'E' : 'W';
  coordinatesElement.textContent = `${Math.abs(lat).toFixed(4)}° ${latHemisphere} / ${Math.abs(lng).toFixed(4)}° ${lonHemisphere}`;
}

function setCity(key: CityKey): void {
  const city = cities[key];
  camera.setCenter(city.lng, city.lat);
  camera.setDistance(DEFAULT_CAMERA_DISTANCE);
  cityButtons.forEach((button) => {
    const selected = button.dataset.location === key;
    button.classList.toggle('is-active', selected);
    if (selected) button.setAttribute('aria-current', 'location');
    else button.removeAttribute('aria-current');
  });
  updateCoordinateReadout();
}

cityButtons.forEach((button) => button.addEventListener('click', () => {
  if (button.dataset.location && button.dataset.location in cities) setCity(button.dataset.location as CityKey);
}));

camera.on('change', updateCoordinateReadout);
tiles.on('status', ({ ready, zoom, loaded, requested }) => {
  tileCountElement.textContent = String(loaded).padStart(2, '0');
  document.querySelector('.connection-dot')?.classList.toggle('is-online', loaded > 0);
  statusElement.textContent = !ready
    ? 'CONNECTING TO OPENFREEMAP'
    : loaded < requested
      ? `LOADING MAP · ${loaded}/${requested}`
      : `MAP ONLINE · Z${zoom}`;
});
tiles.on('tileError', ({ tile, error }) => {
  console.warn(`Could not load map tile ${tile.z}/${tile.x}/${tile.y}`, error);
});

window.addEventListener('resize', () => world.resize(window.innerWidth, window.innerHeight));

setCity('san-francisco');
let previousFrame = performance.now();
function animate(now: number): void {
  requestAnimationFrame(animate);
  const dt = Math.min((now - previousFrame) / 1000, 0.05);
  previousFrame = now;
  camera.update(dt);
  world.render();
}
requestAnimationFrame(animate);
void tiles.initialize().catch((error: unknown) => {
  console.error('Could not initialize OpenFreeMap tiles:', error);
  statusElement.textContent = 'TILE SOURCE UNAVAILABLE';
});
