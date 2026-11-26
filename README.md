# Blockworld

A Vite + Three.js city-walking prototype that fetches OpenFreeMap vector tiles, decodes their feature geometry in the browser, and builds a stylized 3D world. Buildings are extruded from footprints; streets and bridges are generated as meshes. Pedestrians wander through the city while avoiding loaded building footprints. Nearby chunks stream in and out as the camera moves.

## Run locally

```sh
pnpm install
pnpm dev
pnpm typecheck
pnpm build
pnpm preview
```

`pnpm build` runs the TypeScript check before building. `pnpm preview` serves the production output.

## Simulation

- Pedestrians roam around the selected city and are pushed out of building footprints decoded from the streamed vector tiles.
- Use the speed buttons to accelerate the fixed-step simulation; pause or reset walkers at any time.
- Movement is intentionally simple: people choose random nearby destinations and avoid building footprints, but do not yet follow streets or avoid one another.

## Notes

- Vector data and the Liberty style metadata are served by [OpenFreeMap](https://openfreemap.org/); the app reads the style's vector-tile source but renders the geometry itself with Three.js.
- `src/tiles.ts` exposes `tiles.download(x, y, z)`, `tiles.convert(tileData)`, `tiles.worker.init()`, and typed lifecycle hooks (`workerReady`, `downloaded`, `converted`, `error`). Decoding and mesh generation run in its worker; only transferable geometry buffers return to the main thread.
- Adjust `TILE_STREAM_CONFIG.buffer.x/y` in `src/main.ts` to control extra tile rings prefetched beyond the viewport (default: one tile per edge).
- The initial camera opens over San Francisco; use the location chips to jump to Lisbon or Tokyo.
- Drag or two-finger scroll to pan; pinch to zoom (Shift+scroll also zooms). The camera keeps a fixed isometric tilt; use the Rotate 90° button or Q/E to snap the view around.
- Buildings are used as 2D footprint obstacles for pedestrians; there is no vertical collision or street-routing system.
