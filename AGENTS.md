# Agent Guide

## From user (dont edit)

- you are talking with someone who is already familiar with the project
- assume the user knows what you are talking about, to avoid unecessary
  explanations
- ALWAYS keep your messages brief, unless told to explain more

## Commands

```sh
pnpm install        # Install dependencies
pnpm dev            # Start the Vite development server
pnpm typecheck      # Check TypeScript types
pnpm lint           # Lint JavaScript and TypeScript files
pnpm lint -- --fix  # prefer this over pnpm lint
pnpm format         # Apply ESLint autofixes and formatting
pnpm build          # Type-check and create a production build in dist/
pnpm preview        # Preview the production build
```

## Project structure

- `index.html` — app shell and UI overlays.
- `src/main.ts` — creates `Game` with the render-container selector and calls
  `init()`/`start()`.
- `src/game.ts` — application lifecycle, event wiring, UI controls, and
  render-loop startup.
- `src/camera.ts` — damped game-space camera position, fixed pitch, yaw, and
  typed camera events; contains no map projection or tile addressing.
- `src/utils.ts` — game-position, Mercator, XYZ tile, and camera-coordinate
  conversion helpers.
- `src/inputs.ts` — typed `input:*` pointer/keyboard events translated into
  camera commands; binds to the Game render-root element.
- `src/tiles.ts` — `Tiles` download coordinator plus decoded-tile types; accepts
  XYZ updates and emits `tile:ready` as worker results arrive, without a
  tile-data cache.
- `src/tiles.types.ts` — shared decoded-tile and tile-event types.
- `src/tiles.worker.ts` — vector-tile decoding, building normals, and packed
  walkability-mask preprocessing.
- `src/geometry-mask.ts` — rasterizes active-tile walkability into the square
  simulation-domain mask handed to the simulation.
- `src/world.ts` — Three.js scene, floor textures, building meshes, hover
  highlighting, and dot rendering (GPU sprites or instanced meshes).
- `src/simulation.ts` — backend-agnostic simulation facade (agent/infection
  controls, counts, reset); picks the GPU or CPU backend once the renderer
  knows whether WebGPU is available.
- `src/simulation.gpu.ts` — Three.js TSL compute backend writing agent
  positions/infection to storage buffers; emits an `AgentModel`.
- `src/simulation.types.ts` — shared simulation counts and CPU `DotFrame` types.
- `src/simulation.worker.ts` — CPU random-walker backend with mask-based
  building avoidance and spatial-hash infection; emits batched frames.
- `src/simulation.settings.ts` — default simulation parameters, slider ranges,
  and the simulation domain radius/grid resolution.
- `src/style.css` — app layout and styling.
- `public/favicon.svg` — app favicon.

## Notes

- Map data comes from the OpenFreeMap Liberty vector-tile source. The app builds
  its own Three.js geometry and floor textures; it does not render the map style
  through MapLibre.
- Keep responsibilities typed and modular: `Game` gets its render root from a
  CSS selector, wires `input:*` events to `CameraController`, and uses
  `utils.xyzFromCamera()` on camera updates to call `Tiles.load(x, y, z)`.
  `tile:ready` updates `World` and the mask/tile caches in `Game`, which pushes
  `Simulation.setGeometryMask()`. The simulation domain is the square bounding
  box of the tiles currently in view (`Game.updateDomain()`), so it follows pan
  and zoom instead of using a fixed radius. Mask changes must never teleport the
  population: agent positions stay put (only a new `reset` or agent-count
  rebuild respawns them), and the backends only nudge agents that a new mask
  left inside a building, or pull agents that fell outside the domain back to
  its edge. `Simulation` emits `model` (GPU storage buffers), `dots` (CPU
  frames), and `counts`; wire them through `Game`. Do not add tile-view or
  tile-removal events.
- WebGPU is optional: `WebGPURenderer` silently falls back to WebGL2, where TSL
  compute cannot run. `Simulation.initialize(renderer)` therefore picks the
  TSL compute backend only for `backend.isWebGPUBackend` and otherwise drives
  `simulation.worker.ts`. Keep both backends in sync when changing behaviour.
- Report simulation counts after every readback/frame; `counts` has a dedupe
  cache that must be cleared when a backend is (re)created or started.
- Vector-tile decoding, building bounds/normals, floor-texture rasterization,
  and walkability-mask generation run in a Web Worker. Keep GPU mesh creation on
  the main thread and let Three.js frustum-cull tile meshes.
- The camera stores scene-space focus and zoom coordinates; `utils.ts`
  translates them into normalized Web Mercator, lat/lng, and XYZ. `Tiles`
  streams the resulting coordinates without retaining decoded tile data; `World`
  and `Simulation` keep only currently requested tile meshes/masks. Tile detail
  is capped at the source maximum and coarsens to z13 when zoomed out.

## Existing library API (quick reference)

- Earcut — 2D polygon triangulation, including polygons with holes. API:
  `earcut()`, `flatten()`, `deviation()`, `refine()`.
- Three.js — 3D scene graph, geometry, rendering, and math utilities. Polygon
  API: `ShapeUtils.area()`, `ShapeUtils.isClockWise()`,
  `ShapeUtils.triangulateShape()`; `Triangle.getArea()`,
  `Triangle.containsPoint()`.
- Three.js geometry: `BufferGeometry.setAttribute()`, `setIndex()`,
  `computeVertexNormals()`, `computeBoundingBox()`, `computeBoundingSphere()`,
  `dispose()`; `BufferAttribute.getX()`, `getY()`, `getZ()`, `setXYZ()`.
- Three.js transforms: `Vector2/Vector3.set()`, `add()`, `sub()`, `length()`,
  `normalize()`, `distanceTo()`.
