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
- `src/main.ts` — creates `Game` with the render-container selector and calls `init()`/`start()`.
- `src/game.ts` — application lifecycle, event wiring, UI controls, and render-loop startup.
- `src/camera.ts` — damped camera state, Mercator/XYZ transforms, and typed camera events.
- `src/inputs.ts` — typed `input:*` pointer/keyboard events translated into camera commands; binds to the Game render-root element.
- `src/tiles.ts` — MVT decoding plus the `Tiles` cache/streamer; accepts XYZ tile updates and returns cached tiles intersecting the camera viewport from a 1024-item LRU cache.
- `src/world.ts` — Three.js scene, floor textures, building meshes, and hover highlighting.
- `src/simulation.ts` — 1,000 instanced wandering dots, simulation start/step timing, 1×–8× speed control, and streamed building/water collision indexing.
- `src/style.css` — app layout and styling.
- `public/favicon.svg` — app favicon.

## Notes

- Map data comes from the OpenFreeMap Liberty vector-tile source. The app builds its own Three.js geometry and floor textures; it does not render the map style through MapLibre.
- Keep responsibilities typed and modular: `Game` gets its render root from a CSS selector, wires `input:*` events to `CameraController`, and camera `update:xyz` events to `Tiles.load(x, y, z)`. Each frame, `Tiles.getRenderableTiles(camera)` supplies the cached viewport tiles to `World` and `Simulation`; tiles have no lifecycle/view events.
- Tile decoding currently runs on the main thread; no web workers are used.
- The camera tracks normalized Web Mercator coordinates and emits XYZ tile centers; `Tiles` streams those coordinates and retains up to 1024 decoded tiles in an LRU cache. Tile detail is capped at the source maximum and coarsens to z13 when zoomed out.
