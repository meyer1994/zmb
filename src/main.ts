import { CameraController, DEFAULT_CAMERA_DISTANCE } from './camera.ts';
import { TileLoader } from './tiles.ts';
import { World } from './world.ts';
import './style.css';

const worldElement = document.querySelector<HTMLElement>('#world')!;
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
const tiles = new TileLoader();
world.updateCamera(camera);

camera.on('update:xyz', ({ x, y, z }) => tiles.load(x, y, z));
camera.on('update:lnglat', updateCoordinateReadout);
camera.on('update', (updatedCamera) => {
  world.updateCamera(updatedCamera);
  tiles.updateCameraDistance(updatedCamera.cameraDistance);
});
tiles.on('tile:loaded', (tile) => world.update(tile));
tiles.on('tile:removed', (key) => world.remove(key));
tiles.on('tiles:view', (view) => world.setTileView(view));
function updateCoordinateReadout(coordinates = camera.coordinates()): void {
  const { lng, lat } = coordinates;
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

window.addEventListener('resize', () => world.resize(window.innerWidth, window.innerHeight));

setCity('san-francisco');
const initialTile = camera.worldToTile(camera.tileZoomLevel);
tiles.load(initialTile.x, initialTile.y, initialTile.z);
tiles.updateCameraDistance(camera.cameraDistance);
world.start((dt) => camera.update(dt));
void tiles.initialize()
  .then((maxZoom) => camera.setTileZoomRange(Math.min(13, maxZoom), maxZoom))
  .catch((error: unknown) => console.error('Could not initialize OpenFreeMap tiles:', error));
