# Blockworld — 3D Building Viewer

A lightweight Three.js 3D viewer that streams OpenFreeMap vector tiles and displays building footprints as extruded blocks, with water and grass polygons on the ground. Tile fetching, decoding, and rendering run directly on the main thread; there are no web workers or simulation systems.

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
- `src/tiles.ts` fetches vector tiles, simplifies polygon rings with `simplify-js`, and extracts extruded building geometry plus water/grass/park/street/path/bridge polygons. `src/camera.ts` manages the damped camera and normalized Web Mercator coordinates, and emits typed `position`, `center`, `zoom`, `orientation`, and `change` events. `src/main.ts` responds to camera changes, rasterizes distinct grass, park, water, street, path, and bridge colors into tile textures, streams fallback tiles, and caches tile groups with `lru-cache`.
- Tile coordinates use the normalized Web Mercator world convention: `floor(worldX * 2^z)`, `floor(worldY * 2^z)`. X is kept unwrapped for continuous panning and normalized for tile requests; Y is clamped to the valid world range.
- Tile detail drops from the source maximum to z13 when zoomed out; z13 is the coarsest building level in this source.
- Buildings are extruded from their vector-tile polygon footprints, including interior rings, with vertical heights exaggerated 3× for legibility. Streets and paths are painted onto the floor texture with separate colors, and bridges use a darker road color. Simulation features are not rendered.
