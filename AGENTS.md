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
- `src/camera.ts` — damped Three.js camera controls, normalized Web Mercator position, XYZ conversion, and typed camera events.
- `src/tiles.ts` — MVT decoding plus the camera-driven `TileLoader`; emits tile/view/status events and maintains an LRU cache.
- `src/world.ts` — Three.js scene, floor textures, building meshes, hover highlighting, and subscriptions to camera/tile events.
- `src/style.css` — app layout and styling.
- `public/favicon.svg` — app favicon.

## Notes

- Map data comes from the OpenFreeMap Liberty vector-tile source. The app builds its own Three.js geometry and floor textures; it does not render the map style through MapLibre.
- Keep responsibilities event-driven: the tile loader subscribes to camera state changes and emits tile lifecycle/view events; `World` subscribes and owns render objects. Keep DOM/UI wiring in `src/main.ts`.
- Tile decoding currently runs on the main thread; no web workers are used.
- The camera tracks normalized Web Mercator coordinates and converts them to XYZ tiles. Tile detail is capped at the source maximum and coarsens to z13 when zoomed out.
