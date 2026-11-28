export const DEFAULT_SIMULATION_SETTINGS = {
  agentCount: 10_000,
  agentSpeed: 1,
  infectionRadius: 0.25,
  infectionRate: 0.6,
  initialInfectedCount: 1,
} as const;

export const SIMULATION_SETTING_RANGES = {
  agentCount: { min: 1_000, max: 50_000, step: 1_000 },
  agentSpeed: { min: 0.25, max: 16, step: 0.25 },
  infectionRadius: { min: 0.1, max: 0.5, step: 0.05 },
  infectionRate: { min: 0.05, max: 2, step: 0.05 },
  initialInfectedCount: { min: 1, max: 100, step: 1 },
} as const;
