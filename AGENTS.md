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
- `src/main.ts` — app startup, city picker/UI wiring, and the animation loop.
- `src/camera.ts` — damped Three.js camera controls and typed `update:xyz`, `update:lnglat`, and `update` events.
- `src/tiles.ts` — MVT decoding plus the `TileLoader`; accepts XYZ tile updates and emits tile/view events while maintaining an LRU cache.
- `src/world.ts` — Three.js scene, floor textures, building meshes, and hover highlighting; exposes updates for camera and tile events.
- `src/style.css` — app layout and styling.
- `public/favicon.svg` — app favicon.

## Notes

- Map data comes from the OpenFreeMap Liberty vector-tile source. The app builds its own Three.js geometry and floor textures; it does not render the map style through MapLibre.
- Keep responsibilities event-driven and wire them in `src/main.ts`: camera `update:xyz` events call `TileLoader.load(x, y, z)` with unwrapped tile indices and tile zoom; loader `tile:loaded`/`tile:removed`/view events update `World`.
- Tile decoding currently runs on the main thread; no web workers are used.
- The camera tracks normalized Web Mercator coordinates and emits XYZ tile centers; `TileLoader` streams those coordinates. Tile detail is capped at the source maximum and coarsens to z13 when zoomed out.
