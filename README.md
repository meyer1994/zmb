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

- Drag to pan; right-drag, middle-drag, or Shift + left-drag to orbit.
- Scroll to zoom.
- Hover a building to highlight it.
- Use WASD or arrow keys to move the camera target.
- Press `+` / `-` to zoom and `R` to reset the camera orientation and distance.
- Use the city buttons to jump to San Francisco, Lisbon, or Tokyo.

## Notes

- Vector tile metadata and building geometry come from [OpenFreeMap](https://openfreemap.org/) and [OpenStreetMap](https://www.openstreetmap.org/copyright).
- `src/inputs.ts` binds to the Game root and emits typed `input:*` pointer/keyboard events. `src/camera.ts` manages damped camera state and emits typed `update:xyz`, `update:lnglat`, and `update` events. `TileLoader` in `src/tiles.ts` accepts unwrapped XYZ tile centers, streams/caches tiles, and emits decoded tile events. `src/simulation.ts` updates the pedestrians and building-footprint collision index. `src/world.ts` renders the Three.js scene; `src/game.ts` wires the classes and owns the render loop; `src/main.ts` creates `Game('#world')` and calls `init()` then `start()`.
- Tile coordinates use the normalized Web Mercator world convention: `floor(worldX * 2^z)`, `floor(worldY * 2^z)`. X is kept unwrapped for continuous panning and normalized for tile requests; Y is clamped to the valid world range.
- Tile detail drops from the source maximum to z13 when zoomed out; z13 is the coarsest building level in this source. Tile decoding simplifies rings with `simplify-js`; floor colors are rasterized into per-tile textures.
- Buildings are extruded from their vector-tile polygon footprints, including interior rings, with vertical heights exaggerated 3× for legibility. Streets and paths are painted onto the floor texture with separate colors, and bridges use a darker road color.
- The simulation renders 1,000 instanced dots. Building footprint polygons from loaded tiles are spatially indexed and used for collision avoidance.
