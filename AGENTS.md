# Agent Guide

## Commands

```sh
pnpm install   # Install dependencies
pnpm dev       # Start the Vite development server
pnpm typecheck # Check TypeScript types
pnpm build     # Type-check and create a production build in dist/
pnpm preview   # Preview the production build
```

## Project structure

- `index.html` — app shell and UI overlays.
- `src/main.ts` — Three.js scene, camera/input handling, OpenFreeMap tile selection, downloads, worker coordination, and tile lifecycle.
- `src/tiles.ts` — tile downloading, typed lifecycle events, worker initialization, MVT decoding, conversion, materials, and scene geometry reconstruction.
- `src/game.ts` — typed-array pedestrian simulation, building-footprint collision, rendering, and simulation controls.
- `src/style.css` — app layout and styling.
- `public/favicon.svg` — app favicon.

## Notes

- Map data comes from the OpenFreeMap Liberty vector-tile source. The app builds its own Three.js geometry; it does not render the map style through MapLibre.
- `TILE_STREAM_CONFIG` in `src/main.ts` controls the tile buffer around the viewport and concurrent downloads.
- Use `tiles.download(x, y, z)` and `tiles.convert(tileData)` for the tile pipeline. Initialize the converter with `tiles.worker.init()` and subscribe through `tiles.on(...)`.
- Keep heavy tile decoding and geometry construction in the worker. Transfer typed-array buffers back to the main thread; create/attach scene meshes there.
- Tile conversion also extracts building footprint AABBs. Register/unregister them with `PedestrianSimulation` as buffered tiles load and unload.
- The camera uses a fixed isometric tilt and discrete 90° rotations. Tile zoom is capped to keep buildings distinguishable.
