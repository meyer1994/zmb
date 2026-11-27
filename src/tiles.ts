import { TypedEmitter } from 'tiny-typed-emitter';
import type { TileCoordinate } from './utils.ts';

export type { TileCoordinate } from './utils.ts';
export interface FloorGeometryData { polygons: Float32Array[][] }
export interface MeshGeometryData { positions: Float32Array; colors: Float32Array; indices: Uint32Array }
export interface BuildingGeometryData extends MeshGeometryData {
  normals: Float32Array;
  bounds: { center: [number, number, number]; radius: number };
  vertexRanges: Uint32Array;
  faceRanges: Uint32Array;
  footprints: Float32Array[][];
}
export interface WalkabilityMask { resolution: number; blocked: Uint8Array }
export interface DecodedTileData {
  buildings: BuildingGeometryData;
  floorImage: ImageBitmap;
  walkability: WalkabilityMask;
  bridges: FloorGeometryData;
  streets: FloorGeometryData;
  paths: FloorGeometryData;
  grass: FloorGeometryData;
  parks: FloorGeometryData;
  water: FloorGeometryData;
}
export interface LoadedTile extends TileCoordinate { key: string; data: DecodedTileData }
export interface TilesEvents { 'tile:ready': (tile: LoadedTile) => void }
interface TileDecodeResponse { id: number; data?: DecodedTileData; error?: string }

const TILE_STREAM_CONFIG = { maxBuildingZoom: 14 };

/** Streams requested tiles through a decode worker and emits them when ready. */
export class Tiles extends TypedEmitter<TilesEvents> {
  private readonly worker: Worker;
  private nextDecodeId = 1;
  private readonly decodeRequests = new Map<number, {
    resolve: (data: DecodedTileData) => void;
    reject: (error: Error) => void;
  }>();
  private workerError: Error | null = null;
  private tileTemplate = '';
  private sourceMaxZoom = TILE_STREAM_CONFIG.maxBuildingZoom;
  private ready = false;

  constructor() {
    super();
    this.worker = new Worker(new URL('./tiles.worker.ts', import.meta.url), { type: 'module' });
    this.worker.addEventListener('message', this.handleDecodeResult);
    this.worker.addEventListener('error', this.handleWorkerError);
  }

  /** Download and decode one XYZ tile, emitting it when ready. */
  load(x: number, y: number, z: number): void {
    if (!this.ready) throw new Error('Tile source has not been initialized');
    const tile = { x, y, z };
    void this.loadTile(tile).catch((cause: unknown) => {
      console.warn(`Could not fetch/decode tile ${this.tileKey(tile)}`, cause);
    });
  }

  async initialize(): Promise<number> {
    const styleResponse = await fetch('https://tiles.openfreemap.org/styles/liberty', { cache: 'no-store' });
    if (!styleResponse.ok) throw new Error(`Style request failed (${styleResponse.status})`);
    const style = await styleResponse.json() as { sources: Record<string, { type?: string; url?: string }> };
    const source = Object.values(style.sources).find((candidate) => candidate.type === 'vector' && candidate.url);
    if (!source?.url) throw new Error('No vector tile source found');
    const metadataResponse = await fetch(source.url, { cache: 'no-store' });
    if (!metadataResponse.ok) throw new Error(`Tile metadata request failed (${metadataResponse.status})`);
    const metadata = await metadataResponse.json() as { tiles?: string[]; maxzoom?: number };
    if (!metadata.tiles?.length) throw new Error('No vector tile URLs found');

    this.tileTemplate = metadata.tiles[0];
    const advertisedMaxZoom = Number(metadata.maxzoom ?? TILE_STREAM_CONFIG.maxBuildingZoom);
    this.sourceMaxZoom = Math.min(TILE_STREAM_CONFIG.maxBuildingZoom, Math.max(0,
      Number.isFinite(advertisedMaxZoom) ? Math.floor(advertisedMaxZoom) : TILE_STREAM_CONFIG.maxBuildingZoom));
    this.ready = true;
    return this.sourceMaxZoom;
  }

  private tileKey(tile: TileCoordinate): string { return `${tile.z}/${tile.x}/${tile.y}`; }

  private decodeInWorker(bytes: ArrayBuffer, tile: TileCoordinate): Promise<DecodedTileData> {
    if (this.workerError) return Promise.reject(this.workerError);
    const id = this.nextDecodeId++;
    return new Promise<DecodedTileData>((resolve, reject) => {
      this.decodeRequests.set(id, { resolve, reject });
      try {
        this.worker.postMessage({ id, tile, bytes }, [bytes]);
      } catch (cause) {
        this.decodeRequests.delete(id);
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });
  }

  private readonly handleDecodeResult = (event: MessageEvent<TileDecodeResponse>): void => {
    const request = this.decodeRequests.get(event.data.id);
    if (!request) return;
    this.decodeRequests.delete(event.data.id);
    if (event.data.error) request.reject(new Error(event.data.error));
    else if (event.data.data) request.resolve(event.data.data);
    else request.reject(new Error('Tile worker returned an empty result'));
  };

  private readonly handleWorkerError = (event: ErrorEvent): void => {
    this.workerError = new Error(event.message || 'Tile decoding worker failed');
    for (const request of this.decodeRequests.values()) request.reject(this.workerError);
    this.decodeRequests.clear();
  };

  private async download(tile: TileCoordinate): Promise<ArrayBuffer> {
    const count = 2 ** tile.z;
    const x = ((tile.x % count) + count) % count;
    const url = this.tileTemplate.replace('{z}', String(tile.z)).replace('{x}', String(x)).replace('{y}', String(tile.y));
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error(`Tile request failed (${response.status})`);
    return response.arrayBuffer();
  }

  private async loadTile(tile: TileCoordinate): Promise<void> {
    const data = await this.decodeInWorker(await this.download(tile), tile);
    this.emit('tile:ready', { ...tile, key: this.tileKey(tile), data });
  }

}
