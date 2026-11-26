# Blockworld — 3D Building Viewer

A lightweight LittleJS 3D viewer that streams OpenFreeMap vector tiles and displays building footprints as extruded blocks, with water and grass polygons on the ground. Tile fetching, decoding, and rendering run directly on the main thread; there are no web workers or simulation systems.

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
- Use WASD or arrow keys to move the camera target.
- Press `+` / `-` to zoom and `R` to reset the camera orientation and distance.
- Use the city buttons to jump to San Francisco, Lisbon, or Tokyo.

## Notes

- Vector tile metadata and building geometry come from [OpenFreeMap](https://openfreemap.org/) and [OpenStreetMap](https://www.openstreetmap.org/copyright).
- `src/tiles.ts` fetches vector tiles and extracts building bounds plus triangulated water/grass polygons. `src/camera.ts` manages the damped camera and normalized Web Mercator coordinates; `src/main.ts` draws the scene with LittleJS and streams nearby tiles.
- Tile coordinates use the normalized Web Mercator world convention: `floor(worldX * 2^z)`, `floor(worldY * 2^z)`. X is kept unwrapped for continuous panning and normalized for tile requests; Y is clamped to the valid world range.
- Building footprints are represented as bounding boxes in this simplified viewer; roads, land cover, and simulation features have been removed.
