# Blockworld

A Three.js city viewer built from OpenFreeMap vector tiles. It renders extruded
buildings, styled ground surfaces, and a crowd of wandering dots with a
proximity-based infection simulation.

## Run

```sh
pnpm install
pnpm dev
```

Useful checks: `pnpm typecheck`, `pnpm lint`, and `pnpm build` (`build`
type-checks before bundling).

## Controls

- Drag to pan; right-drag, middle-drag, or Shift + left-drag to rotate.
- Scroll to zoom. The camera limits how close you can zoom.
- Use WASD or arrow keys to move; `+` / `-` to zoom; `R` to reset.
- Choose a city and one of 23 map themes (grouped into map libraries, light, dark,
  nature, warm, and neon); adjust agents, speed, and infection settings with
  sliders. Add infected agents with the +1/+5/+10/+50/+100 buttons.
- Hover a building to highlight it.

## Architecture

- `src/game.ts` wires the app lifecycle, camera, tile stream, simulation, and
  render loop.
- `src/camera.ts` manages the Three.js camera; `src/utils.ts` handles Mercator
  projection and XYZ tile coordinates.
- `src/tiles.ts` downloads tiles and decodes them in `src/tiles.worker.ts`. The
  worker prepares building geometry, floor polygons, and packed walkability
  masks; `src/world.ts` renders them with Three.js `WebGPURenderer`, which falls
  back to WebGL2 when WebGPU is unavailable.
- `src/simulation.ts` uses TSL GPU compute for the crowd when WebGPU is
  available, with a worker-based CPU fallback. GPU agents use a walkability grid
  and local infection grid; the fallback sends batched snapshots (`update:dots`)
  with backpressure.

Tile detail is capped at the source maximum (up to z18) and coarsens to z13 when
zoomed out. Tile data is from [OpenFreeMap](https://openfreemap.org/);
underlying map data is from
[OpenStreetMap](https://www.openstreetmap.org/copyright).
