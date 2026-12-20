/** Recommended query `staleTime` tiers in milliseconds. */
export const QUERY_STALE = Object.freeze({
  REALTIME: 5_000,
  DEFAULT: 30_000,
  MODERATE: 120_000,
  STATIC: 600_000,
} as const);

export type QueryStaleTier = keyof typeof QUERY_STALE;
