# Blockworld

A small Vite + Three.js prototype that fetches OpenFreeMap vector tiles, decodes their feature geometry in the browser, and builds a stylized 3D world from it. Buildings are extruded from footprints; streets and bridges are generated as meshes. Nearby chunks stream in and out as the camera moves, and the renderer selects source tile zooms based on camera distance. Zooming out is capped at the highest-detail building tile level (z14), avoiding overzooming beyond the source geometry.

## Run locally

```sh
pnpm install
pnpm dev
pnpm typecheck
pnpm build
pnpm preview
```

`pnpm build` runs the TypeScript check before building. `pnpm preview` serves the production output.

## Notes

- Vector data and the Liberty style metadata are served by [OpenFreeMap](https://openfreemap.org/); the app reads the style's vector-tile source but renders the geometry itself with Three.js.
- Tile processing is split into `downloadTile(x, y, z)` (fetch PBF bytes) and `convertTile(tileData)`; tile decoding and mesh generation run in a Web Worker, with only transferable geometry buffers returned to the main thread. Adjust `TILE_STREAM_CONFIG.buffer.x/y` in `src/main.ts` to control how many extra tile rings are prefetched beyond the viewport bounds (default: one tile per edge). Increase it for more look-ahead at the cost of more downloads and conversion work.
- The initial camera opens over San Francisco; use the location chips to jump to Lisbon or Tokyo.
- Drag or two-finger scroll to pan; pinch to zoom (Shift+scroll also zooms). The camera keeps a fixed isometric tilt; use the Rotate 90° button or Q/E to snap the view around.
- This prototype is visual only; it does not create gameplay physics or collision geometry.
