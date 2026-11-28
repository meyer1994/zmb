/** Agent totals rendered by the UI stats panel. */
export interface SimulationCounts { agents: number; infected: number }

/**
 * CPU simulation snapshot: scene-local agent positions and infection states.
 * `positions` is a flat `[x, z, ...]` array with one entry per agent.
 */
export interface DotFrame {
  positions: Float32Array;
  infected: Uint8Array;
  count: number;
}
