# Blockworld — 3D Building Viewer

A lightweight Three.js viewer that streams OpenFreeMap vector tiles, extrudes building footprints, colors water/parks/streets on the ground, and animates 1,000 wandering dots that avoid building footprints. Tile downloads and vector decoding run asynchronously through a Web Worker; Three.js objects are created on the main thread.

## Run locally

```sh
pnpm install
pnpm dev
pnpm typecheck
pnpm build
pnpm preview
```

`pnpm build` runs the TypeScript check before creating a production build.

## Controls

- Drag to pan; right-drag, middle-drag, or Shift + left-drag to rotate horizontally.
- Scroll to zoom.
- Hover a building to highlight it.
- Use WASD or arrow keys to move the camera target.
- Press `+` / `-` to zoom and `R` to reset the camera orientation and distance.
- Use the city buttons to jump to San Francisco, Lisbon, or Tokyo.
- Choose a simulation speed of 1×, 2×, 4×, 8×, or 16×.

## Architecture

`src/main.ts` constructs `Game('#world')`, then calls `init()` and `start()`. `Game` (`src/game.ts`) owns application lifecycle, city/map origin, tile request/display sets, and the render loop. It creates and connects the other modules:

- `KeyboardInputs` and `UIInputs` emit typed `input:*` events. `Game` routes camera commands to `CameraController`, simulation speed to `Simulation`, and style selection to `World`. Pointer and wheel gestures are handled by Three.js `MapControls` inside `CameraController`.
- `CameraController` maintains a damped, game-space camera target and distance, and emits `update` when the view changes. `Game.updateCameraView()` adjusts the view, determines the appropriate tile zoom, converts the focus to XYZ, synchronizes the tile set, requests missing tiles, and updates the geographic coordinate readout.
- `Tiles` emits `tile:ready` with decoded tile data. `Game` ignores results that are no longer active; accepted results are passed to both `World.addTile()` and `Simulation.addTile()`.
- `Simulation` emits `update:dot` frames, which `Game` passes to `World.updateDots()` for instanced rendering.
- The animation loop updates the Three.js timer, keyboard input, camera, simulation, and renderer in that order.

The camera's geographic position is not stored in the camera controller. The controller works in local Three.js coordinates; `utils.ts` (`src/utils.ts`) performs geographic projection and tile addressing. `Game` uses sets for requested, loaded, active, target, and displayed tile keys. When the camera changes tile coverage, it keeps the previous displayed set active alongside the target set until every target tile has loaded, then commits the new set. This avoids replacing a complete view with a partially loaded one. Results for tiles no longer active are discarded. `World` and `Simulation` remove inactive tile resources rather than maintaining a decoded-tile cache.

## Coordinate and tile transformations

The map uses normalized Spherical/Web Mercator coordinates scaled into game units. `EARTH_CIRCUMFERENCE` is approximately 40,075,016.69 m and `WORLD_SCALE` is `0.05`, so one full projected world has `WORLD_SIZE = EARTH_CIRCUMFERENCE * WORLD_SCALE` units on each axis.

1. `worldPositionFromLngLat(lng, lat)` clamps latitude to the Web Mercator limit (about ±85.0511°), then projects longitude linearly to world X and latitude through the Mercator formula to world Z. X increases eastward; Z follows the downward-increasing tile Y convention (north is smaller Z). Longitude is not clamped, which allows continuous/unwrapped X coordinates while panning across the antimeridian.
2. A selected city is the `MapOrigin`. `worldPositionFromLocal()` projects that origin and adds the camera's local X/Z offset. The inverse helpers convert the local focus back to longitude/latitude for the coordinate readout; longitude wraps to `[-180°, 180°)`.
3. `tileZoomFromDistance()` chooses an integer zoom from camera distance and vertical field of view. It compares the visible world span with tile spans and uses separate thresholds for zooming in and out to reduce zoom-level flicker. The configured range is from z13 (or the source maximum if lower) through the advertised source maximum, capped at z18.
4. `xyzFromWorldPosition()` addresses a world position with `floor((coordinate / WORLD_SIZE) * 2^z)`. Y is clamped to `[0, 2^z - 1]`; X is intentionally left unwrapped. `xyzFromLocalPosition()` first converts the local camera focus through the selected origin.
5. `Game.tilesAround()` selects a square radius of three tiles around the center, clipped vertically to the valid world. Tiles are requested nearest to center first. Before a URL is formed, `Tiles.download()` wraps X modulo `2^z`, but retains the original X for local placement and its request key.

The decoder converts vector tile coordinates (whose layer extent is typically 4096) into game-space offsets within a tile. `tileSpan(z) = WORLD_SIZE / 2^z`; a tile-local coordinate is `(point / layerExtent) * tileSpan`. The decoder stores these offsets in X/Z, while `tilePosition()` places each rendered group at that tile's world origin relative to the selected `MapOrigin`. Consequently, local tile geometry can be reused without embedding the map origin into its vertices.

## Tile download and decode pipeline

### Download

`Tiles.initialize()` (`src/tiles.ts`) fetches the OpenFreeMap Liberty style JSON, finds its vector source, fetches that source's TileJSON metadata, and reads the tile URL template and maximum zoom. The maximum zoom is capped at 18; `Game` uses it to configure both tile selection and simulation zoom.

For each missing XYZ tile, `Game` calls `Tiles.load(x, y, z)`. `Tiles` substitutes `{z}`, wrapped `{x}`, and `{y}` into the metadata URL template and fetches the tile bytes as an `ArrayBuffer`. It does not cache tile responses. The buffer is transferred to the module worker (`src/tiles.worker.ts`) with a monotonically increasing request ID. The coordinator maps worker responses back to pending promises and emits `tile:ready` on success; fetch/decode errors are logged and do not emit a ready event.

### Decode in the worker

`TileDecoder` parses the protobuf bytes with `@mapbox/vector-tile` and `pbf`, then produces typed, render-oriented arrays:

- **Buildings:** Polygon rings are split into outer rings and holes, simplified with `simplify-js` while preserving ring orientation, and triangulated with `earcut`. The polygons are extruded using source height/min-height properties (with defaults and bounds); heights are scaled for the projected tile latitude and exaggerated 3×. The worker creates indexed positions, triangle indices, vertex normals, bounds, per-building vertex/face ranges, heights, and footprints. Features marked `hide_3d` are skipped.
- **Transportation and ground cover:** Road/path line features are expanded into ribbon polygons using class-dependent widths; tunnel features are omitted and bridges are separated from streets and paths. Polygon layers are selected into water, grass, and park surfaces. All floor polygons are converted to tile-local coordinates and returned as typed arrays, including their interior rings.
- **Walkability:** Building footprints and water polygons are rasterized to a 256×256 per-tile blocked-cell mask. The mask is bit-packed into a `Uint8Array` and returned with the geometry for the simulation's navigation data.

The worker transfers the resulting typed-array buffers back to the main thread rather than copying them. It does not create Three.js objects or rasterize floor textures. Those tasks happen after `tile:ready` on the main thread.

## Tile rendering and lifecycle

`World` (`src/world.ts`) creates a Three.js `Group` per active tile. Each group contains:

- A ground plane sized to the tile span and a 512×512 `CanvasTexture`. `World.makeFloorTexture()` paints the base color and then the decoded grass, park, water, street, path, and bridge polygons into that canvas. The texture is used by a standard material.
- An optional building mesh backed by the worker's indexed position, normal, and index arrays. Building colors are generated from height and the active style; buildings share a standard material. Stored face/vertex ranges support per-building hover highlighting.

`tilePosition()` positions the group relative to the map origin. Three.js performs frustum culling for tile meshes; only tiles in the active set are kept in `World`. When a tile becomes inactive, its group and owned geometry/material/texture resources are disposed. Changing style rebuilds active tile groups from their decoded data. Hover uses a raycaster against active building meshes.

The worker has already prepared the simulation walkability mask alongside render geometry. `Simulation` keeps masks only for active tiles, merges walkable cells into ground rectangles when rebuilding its Recast navigation mesh, and drives the wandering dots independently of camera rendering. `World` draws those dots with instanced meshes.

## Notes

- Tile data comes from [OpenFreeMap](https://openfreemap.org/) and underlying map data from [OpenStreetMap](https://www.openstreetmap.org/copyright).
- Tile detail is capped at the source maximum and coarsens to z13 when zoomed out (or to the source maximum when it is below z13).
- The simulation advances 1,000 dots that avoid building footprints and water. Call `Simulation.start()` once, then `Simulation.tick(dt)` for each step; `startTime`, `stepCount`, and `elapsedSeconds` expose its timing.
