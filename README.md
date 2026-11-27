# Blockworld — 3D Building Viewer

A lightweight Three.js viewer that streams OpenFreeMap vector tiles, extrudes building footprints, colors water/parks/streets on the ground, and animates 1,000 wandering dots that avoid building footprints. Tile fetching, decoding, and rendering run directly on the main thread.

## Run locally

```sh
pnpm install
pnpm dev
pnpm typecheck
pnpm build
pnpm preview
```

`pnpm build` runs the TypeScript check before creating the production build.

## Controls

- Drag to pan; right-drag, middle-drag, or Shift + left-drag to rotate horizontally.
- Scroll to zoom.
- Hover a building to highlight it.
- Use WASD or arrow keys to move the camera target.
- Press `+` / `-` to zoom and `R` to reset the camera orientation and distance.
- Use the city buttons to jump to San Francisco, Lisbon, or Tokyo.
- Choose a simulation speed of 1×, 2×, 4×, or 8×.

## Notes

- Vector tile metadata and building geometry come from [OpenFreeMap](https://openfreemap.org/) and [OpenStreetMap](https://www.openstreetmap.org/copyright).
- `src/inputs.ts` binds to the Game root and emits typed `input:*` pointer/keyboard events. `src/camera.ts` manages damped camera state and emits typed `update:xyz`, `update:lnglat`, and `update` events. `Tiles` in `src/tiles.ts` accepts unwrapped XYZ centers, streams into a 1024-item LRU cache, and returns cached tiles intersecting the camera viewport. Each frame, `World` renders that selection and `Simulation` synchronizes its building collision index to it; no tile removal/view events are needed. `src/game.ts` wires the classes and owns the render loop; `src/main.ts` creates `Game('#world')` and calls `init()` then `start()`.
- Tile coordinates use the normalized Web Mercator world convention: `floor(worldX * 2^z)`, `floor(worldY * 2^z)`. X is kept unwrapped for continuous panning and normalized for tile requests; Y is clamped to the valid world range.
- Tile detail drops from the source maximum to z13 when zoomed out; z13 is the coarsest building level in this source. Tile decoding simplifies rings with `simplify-js`; floor colors are rasterized into per-tile textures.
- Buildings are extruded from their vector-tile polygon footprints, including interior rings, with vertical heights exaggerated 3× for legibility. Streets and paths are painted onto the floor texture with separate colors, and bridges use a darker road color.
- The simulation renders 1,000 instanced dots that avoid buildings and water. Call `Simulation.start()` once, then `Simulation.tick(dt)` for each step; `startTime`, `stepCount`, and `elapsedSeconds` expose its timing. Building and water polygons from rendered tiles are spatially indexed as impassable areas.
