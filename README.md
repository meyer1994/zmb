# Blockworld

A small Vite + Three.js prototype that fetches OpenFreeMap vector tiles, decodes their feature geometry in the browser, and builds a stylized 3D world from it. Buildings are extruded from footprints; streets and bridges are generated as meshes. Nearby vector-tile chunks stream in and out as the camera moves.

## Run locally

```sh
pnpm install
pnpm dev
```

Create a production build with `pnpm build` and preview it with `pnpm preview`.

## Notes

- Vector data and the Liberty style metadata are served by [OpenFreeMap](https://openfreemap.org/); the app reads the style's vector-tile source but renders the geometry itself with Three.js.
- The initial camera opens over San Francisco; use the location chips to jump to Lisbon or Tokyo.
- Drag to pan, right-drag to orbit, and scroll to zoom.
- This prototype is visual only; it does not create gameplay physics or collision geometry.
