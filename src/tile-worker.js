import { convertTile } from './tile-converter.js';

self.addEventListener('message', (event) => {
  const { id, bytes, descriptor } = event.data;
  try {
    const result = convertTile(bytes, descriptor);
    self.postMessage({ id, meshes: result.meshes }, result.transferables);
  } catch (error) {
    self.postMessage({
      id,
      error: {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      },
    });
  }
});
