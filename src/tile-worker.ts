import { convertTile } from './tile-converter.ts';

interface TileWorkerRequest {
  id: number;
  bytes: ArrayBuffer;
  descriptor: { tileY: number; tileZoom: number };
}

interface TileWorkerScope {
  addEventListener(type: 'message', listener: (event: MessageEvent<TileWorkerRequest>) => void): void;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

const workerScope = self as unknown as TileWorkerScope;

workerScope.addEventListener('message', (event) => {
  const { id, bytes, descriptor } = event.data;
  try {
    const result = convertTile(bytes, descriptor);
    workerScope.postMessage({ id, meshes: result.meshes }, result.transferables);
  } catch (error) {
    workerScope.postMessage({
      id,
      error: {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      },
    });
  }
});
