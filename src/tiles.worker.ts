import { TileDecoder } from './tiles.ts';
import type { DecodedTileData, TileCoordinate } from './tiles.ts';

interface DecodeRequest { id: number; tile: TileCoordinate; bytes: ArrayBuffer }
interface DecodeResult { id: number; data?: DecodedTileData; error?: string }

const decoder = new TileDecoder();
const workerScope = self as unknown as {
  addEventListener(type: 'message', listener: (event: MessageEvent<DecodeRequest>) => void): void;
  postMessage(message: unknown, transferables: Transferable[]): void;
};

function collectTransferables(value: unknown, transferables: Transferable[], seen: Set<ArrayBuffer>): void {
  if (value instanceof ImageBitmap) {
    transferables.push(value);
    return;
  }
  if (value instanceof ArrayBuffer) {
    if (!seen.has(value)) {
      seen.add(value);
      transferables.push(value);
    }
    return;
  }
  if (ArrayBuffer.isView(value)) {
    if (value.buffer instanceof ArrayBuffer && !seen.has(value.buffer)) {
      seen.add(value.buffer);
      transferables.push(value.buffer);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectTransferables(item, transferables, seen);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const item of Object.values(value)) collectTransferables(item, transferables, seen);
}

workerScope.addEventListener('message', (event: MessageEvent<DecodeRequest>) => {
  void decodeTile(event.data);
});

async function decodeTile({ id, tile, bytes }: DecodeRequest): Promise<void> {
  try {
    const data = await decoder.decode(bytes, tile);
    const transferables: Transferable[] = [];
    collectTransferables(data, transferables, new Set());
    workerScope.postMessage({ id, data } satisfies DecodeResult, transferables);
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : String(cause);
    workerScope.postMessage({ id, error } satisfies DecodeResult, []);
  }
}
